import { randomUUID } from "node:crypto";
import type { ConstraintRecord, Entity, Entity2D } from "./types.js";
import type { SceneGraph } from "./SceneGraph.js";
import { ParametricEngine } from "./ParametricEngine.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  distance,
  mirrorPointAcrossLine,
  normalizeAngle,
  point,
  pointsFromCoords,
  coordsFromPoints,
  sub,
  type Point2D,
} from "../utils/math2d.js";

const EPS = 1e-9;

export interface SolveResult {
  converged: boolean;
  iterations: number;
  maxResidual: number;
  updatedEntityIds: string[];
}

function getAnchorPoint(entity: Entity2D, key?: string): Point2D {
  const k = (key ?? "").toLowerCase();
  switch (entity.type) {
    case "point":
      return point(entity.coords[0], entity.coords[1]);
    case "line":
      if (k === "end" || k === "p2" || k === "1") {
        return point(entity.coords[2], entity.coords[3]);
      }
      if (k === "mid" || k === "midpoint") {
        return point(
          (entity.coords[0] + entity.coords[2]) / 2,
          (entity.coords[1] + entity.coords[3]) / 2,
        );
      }
      return point(entity.coords[0], entity.coords[1]);
    case "circle":
    case "ellipse":
      return point(entity.coords[0], entity.coords[1]);
    case "arc":
      if (k === "start") {
        return point(
          entity.coords[0] + entity.coords[2] * Math.cos(entity.coords[3]),
          entity.coords[1] + entity.coords[2] * Math.sin(entity.coords[3]),
        );
      }
      if (k === "end") {
        return point(
          entity.coords[0] + entity.coords[2] * Math.cos(entity.coords[4]),
          entity.coords[1] + entity.coords[2] * Math.sin(entity.coords[4]),
        );
      }
      return point(entity.coords[0], entity.coords[1]);
    case "rectangle":
      if (k === "center") {
        return point(
          entity.coords[0] + entity.coords[2] / 2,
          entity.coords[1] + entity.coords[3] / 2,
        );
      }
      return point(entity.coords[0], entity.coords[1]);
    default:
      return point(entity.coords[0] ?? 0, entity.coords[1] ?? 0);
  }
}

function translateWorkingEntity(entity: Entity2D, dx: number, dy: number): number {
  const delta = Math.hypot(dx, dy);
  if (delta <= 1e-12) {
    return 0;
  }
  switch (entity.type) {
    case "point":
    case "line":
    case "polygon":
    case "polyline":
    case "spline":
      for (let i = 0; i + 1 < entity.coords.length; i += 2) {
        entity.coords[i] += dx;
        entity.coords[i + 1] += dy;
      }
      return delta;
    case "circle":
    case "arc":
    case "ellipse":
    case "rectangle":
      entity.coords[0] += dx;
      entity.coords[1] += dy;
      return delta;
    default:
      if (entity.coords.length >= 2) {
        entity.coords[0] += dx;
        entity.coords[1] += dy;
      }
      return delta;
  }
}

function moveAnchorPoint(entity: Entity2D, key: string | undefined, target: Point2D): number {
  const k = (key ?? "").toLowerCase();
  if (entity.type === "line") {
    if (k === "end" || k === "p2" || k === "1") {
      const d = Math.hypot(target.x - entity.coords[2], target.y - entity.coords[3]);
      entity.coords[2] = target.x;
      entity.coords[3] = target.y;
      return d;
    }
    if (k === "start" || k === "p1" || k === "0" || k === "") {
      const d = Math.hypot(target.x - entity.coords[0], target.y - entity.coords[1]);
      entity.coords[0] = target.x;
      entity.coords[1] = target.y;
      return d;
    }
  }
  const current = getAnchorPoint(entity, key);
  return translateWorkingEntity(entity, target.x - current.x, target.y - current.y);
}

function lineLength(entity: Entity2D): number {
  return Math.hypot(
    entity.coords[2] - entity.coords[0],
    entity.coords[3] - entity.coords[1],
  );
}

function mirrorCoords(entity: Entity2D, axisA: Point2D, axisB: Point2D): number[] {
  switch (entity.type) {
    case "point": {
      const p = mirrorPointAcrossLine(point(entity.coords[0], entity.coords[1]), axisA, axisB);
      return [p.x, p.y];
    }
    case "line":
    case "polygon":
    case "polyline":
    case "spline": {
      const pts = pointsFromCoords(entity.coords).map((p) =>
        mirrorPointAcrossLine(p, axisA, axisB),
      );
      return coordsFromPoints(pts);
    }
    case "circle": {
      const c = mirrorPointAcrossLine(point(entity.coords[0], entity.coords[1]), axisA, axisB);
      return [c.x, c.y, entity.coords[2]];
    }
    case "arc": {
      const c = mirrorPointAcrossLine(point(entity.coords[0], entity.coords[1]), axisA, axisB);
      const r = entity.coords[2];
      const s = mirrorPointAcrossLine(
        point(entity.coords[0] + r * Math.cos(entity.coords[3]), entity.coords[1] + r * Math.sin(entity.coords[3])),
        axisA,
        axisB,
      );
      const e = mirrorPointAcrossLine(
        point(entity.coords[0] + r * Math.cos(entity.coords[4]), entity.coords[1] + r * Math.sin(entity.coords[4])),
        axisA,
        axisB,
      );
      return [
        c.x,
        c.y,
        r,
        normalizeAngle(Math.atan2(e.y - c.y, e.x - c.x)),
        normalizeAngle(Math.atan2(s.y - c.y, s.x - c.x)),
      ];
    }
    case "ellipse": {
      const c = mirrorPointAcrossLine(point(entity.coords[0], entity.coords[1]), axisA, axisB);
      const rot = entity.coords[4] ?? 0;
      const tip = mirrorPointAcrossLine(
        point(
          entity.coords[0] + entity.coords[2] * Math.cos(rot),
          entity.coords[1] + entity.coords[2] * Math.sin(rot),
        ),
        axisA,
        axisB,
      );
      return [
        c.x,
        c.y,
        entity.coords[2],
        entity.coords[3],
        normalizeAngle(Math.atan2(tip.y - c.y, tip.x - c.x)),
      ];
    }
    case "rectangle": {
      const [x, y, w, h] = entity.coords;
      const corners = [
        point(x, y),
        point(x + w, y),
        point(x + w, y + h),
        point(x, y + h),
      ].map((p) => mirrorPointAcrossLine(p, axisA, axisB));
      const minX = Math.min(...corners.map((p) => p.x));
      const minY = Math.min(...corners.map((p) => p.y));
      const maxX = Math.max(...corners.map((p) => p.x));
      const maxY = Math.max(...corners.map((p) => p.y));
      return [minX, minY, maxX - minX, maxY - minY];
    }
    default:
      return [...entity.coords];
  }
}

export class ConstraintSolver {
  constructor(
    private readonly parametricEngine: ParametricEngine,
    private readonly sceneGraph?: SceneGraph,
  ) {}

  addConstraint(
    type: string,
    entities: string[],
    data?: Record<string, unknown>,
  ): ConstraintRecord {
    const prevEntities = new Map<string, Entity>();
    if (this.sceneGraph) {
      const referencedIds = new Set<string>(entities);
      for (const existing of this.parametricEngine.listConstraints()) {
        for (const id of existing.entities) {
          referencedIds.add(id);
        }
      }
      for (const id of referencedIds) {
        const ent = this.sceneGraph.getEntity(id);
        if (ent && is2dEntity(ent)) {
          prevEntities.set(id, JSON.parse(JSON.stringify(ent)) as Entity);
        }
      }
    }
    const record = this.parametricEngine.addConstraint({
      id: randomUUID(),
      type,
      entities: [...entities],
      data,
    });
    if (this.sceneGraph) {
      try {
        const result = this.solveAll();
        if (!result.converged) {
          this.parametricEngine.deleteConstraint(record.id);
          if (result.updatedEntityIds.length > 0) {
            const toRestore: Entity[] = [];
            for (const id of result.updatedEntityIds) {
              const prev = prevEntities.get(id);
              if (prev) toRestore.push(prev);
            }
            if (toRestore.length > 0) {
              this.sceneGraph.replaceEntities(toRestore);
            }
          }
          throw new Error(
            `Constraint "${type}" cannot be satisfied on fixed/locked or conflicting geometry (residual=${result.maxResidual.toFixed(6)})`,
          );
        }
      } catch (err) {
        this.parametricEngine.deleteConstraint(record.id);
        throw err;
      }
    }
    return record;
  }

  listConstraints(): ConstraintRecord[] {
    return this.parametricEngine.listConstraints();
  }

  applyParameterUpdate(parameterName: string, newValue: number): SolveResult {
    const constraints = this.parametricEngine.listConstraints();
    let updatedAny = false;
    for (const c of constraints) {
      const data = c.data ?? {};
      const linkedParam =
        typeof data.parameter === "string"
          ? data.parameter
          : typeof data.label === "string"
            ? data.label
            : undefined;
      if (linkedParam === parameterName) {
        this.parametricEngine.updateConstraint({
          ...c,
          data: { ...data, value: newValue },
        });
        updatedAny = true;
      }
    }
    if (!updatedAny && !this.sceneGraph) {
      return { converged: true, iterations: 0, maxResidual: 0, updatedEntityIds: [] };
    }
    return this.solveAll();
  }

  solveAll(maxIterations = 40, tolerance = 1e-6): SolveResult {
    if (!this.sceneGraph) {
      return { converged: true, iterations: 0, maxResidual: 0, updatedEntityIds: [] };
    }
    const constraints = this.parametricEngine.listConstraints();
    if (constraints.length === 0) {
      return { converged: true, iterations: 0, maxResidual: 0, updatedEntityIds: [] };
    }

    const fixedIds = new Set<string>();
    const layers = this.sceneGraph.getLayers();
    const working = new Map<string, Entity2D>();
    const originalCoords = new Map<string, number[]>();

    for (const c of constraints) {
      if (c.type === "fixed") {
        for (const id of c.entities) {
          fixedIds.add(id);
        }
      }
      for (const id of c.entities) {
        if (!working.has(id)) {
          const ent = this.sceneGraph.getEntity(id);
          if (ent && is2dEntity(ent)) {
            const cloned = JSON.parse(JSON.stringify(ent)) as Entity2D;
            working.set(id, cloned);
            originalCoords.set(id, [...cloned.coords]);
            if (layers.get(cloned.layer ?? "0")?.locked) {
              fixedIds.add(id);
            }
          }
        }
      }
    }

    let iterations = 0;
    let maxResidual = 0;
    for (let iter = 0; iter < maxIterations; iter++) {
      iterations = iter + 1;
      maxResidual = 0;
      for (const c of constraints) {
        const delta = this.projectConstraint(c, working, fixedIds);
        if (delta > maxResidual) {
          maxResidual = delta;
        }
      }
      if (maxResidual <= tolerance) {
        break;
      }
    }

    const changed: Entity[] = [];
    for (const [id, ent] of working.entries()) {
      const orig = originalCoords.get(id)!;
      const modified =
        orig.length !== ent.coords.length ||
        orig.some((v, idx) => Math.abs(v - ent.coords[idx]) > 1e-9);
      if (modified) {
        changed.push(ent);
      }
    }

    if (changed.length > 0) {
      this.sceneGraph.replaceEntities(changed);
    }

    return {
      converged: maxResidual <= tolerance,
      iterations,
      maxResidual,
      updatedEntityIds: changed.map((e) => e.id),
    };
  }

  private projectConstraint(
    c: ConstraintRecord,
    working: Map<string, Entity2D>,
    fixedIds: ReadonlySet<string>,
  ): number {
    const data = c.data ?? {};
    switch (c.type) {
      case "fixed":
        return 0;

      case "horizontal": {
        const line = working.get(c.entities[0]);
        if (!line || line.type !== "line") return 0;
        const len = lineLength(line);
        if (len <= EPS) return 0;
        if (fixedIds.has(line.id)) {
          return Math.abs(line.coords[3] - line.coords[1]);
        }
        const dir = line.coords[2] >= line.coords[0] ? 1 : -1;
        const targetX = line.coords[0] + dir * len;
        const targetY = line.coords[1];
        const delta = Math.hypot(targetX - line.coords[2], targetY - line.coords[3]);
        line.coords[2] = targetX;
        line.coords[3] = targetY;
        return delta;
      }

      case "vertical": {
        const line = working.get(c.entities[0]);
        if (!line || line.type !== "line") return 0;
        const len = lineLength(line);
        if (len <= EPS) return 0;
        if (fixedIds.has(line.id)) {
          return Math.abs(line.coords[2] - line.coords[0]);
        }
        const dir = line.coords[3] >= line.coords[1] ? 1 : -1;
        const targetX = line.coords[0];
        const targetY = line.coords[1] + dir * len;
        const delta = Math.hypot(targetX - line.coords[2], targetY - line.coords[3]);
        line.coords[2] = targetX;
        line.coords[3] = targetY;
        return delta;
      }

      case "parallel": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        if (!a || !b || a.type !== "line" || b.type !== "line") return 0;
        const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
        const mov = ref === a ? b : a;
        const refLen = lineLength(ref);
        const movLen = lineLength(mov);
        if (refLen <= EPS || movLen <= EPS) return 0;
        const ux = (ref.coords[2] - ref.coords[0]) / refLen;
        const uy = (ref.coords[3] - ref.coords[1]) / refLen;
        const mvx = mov.coords[2] - mov.coords[0];
        const mvy = mov.coords[3] - mov.coords[1];
        const sign = mvx * ux + mvy * uy >= 0 ? 1 : -1;
        const tx = mov.coords[0] + sign * movLen * ux;
        const ty = mov.coords[1] + sign * movLen * uy;
        const delta = Math.hypot(tx - mov.coords[2], ty - mov.coords[3]);
        if (fixedIds.has(mov.id)) return delta;
        mov.coords[2] = tx;
        mov.coords[3] = ty;
        return delta;
      }

      case "perpendicular": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        if (!a || !b || a.type !== "line" || b.type !== "line") return 0;
        const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
        const mov = ref === a ? b : a;
        const refLen = lineLength(ref);
        const movLen = lineLength(mov);
        if (refLen <= EPS || movLen <= EPS) return 0;
        const ux = (ref.coords[2] - ref.coords[0]) / refLen;
        const uy = (ref.coords[3] - ref.coords[1]) / refLen;
        const n1x = -uy;
        const n1y = ux;
        const mvx = mov.coords[2] - mov.coords[0];
        const mvy = mov.coords[3] - mov.coords[1];
        const sign = mvx * n1x + mvy * n1y >= 0 ? 1 : -1;
        const tx = mov.coords[0] + sign * movLen * n1x;
        const ty = mov.coords[1] + sign * movLen * n1y;
        const delta = Math.hypot(tx - mov.coords[2], ty - mov.coords[3]);
        if (fixedIds.has(mov.id)) return delta;
        mov.coords[2] = tx;
        mov.coords[3] = ty;
        return delta;
      }

      case "concentric": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        if (!a || !b) return 0;
        const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
        const mov = ref === a ? b : a;
        const dx = ref.coords[0] - mov.coords[0];
        const dy = ref.coords[1] - mov.coords[1];
        if (fixedIds.has(mov.id)) {
          return Math.hypot(dx, dy);
        }
        return translateWorkingEntity(mov, dx, dy);
      }

      case "equal": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        if (!a || !b) return 0;
        const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
        const mov = ref === a ? b : a;
        if (ref.type === "line" && mov.type === "line") {
          const targetLen = lineLength(ref);
          const curLen = lineLength(mov);
          if (fixedIds.has(mov.id)) {
            return Math.abs(targetLen - curLen);
          }
          const ux = curLen > EPS ? (mov.coords[2] - mov.coords[0]) / curLen : 1;
          const uy = curLen > EPS ? (mov.coords[3] - mov.coords[1]) / curLen : 0;
          const tx = mov.coords[0] + ux * targetLen;
          const ty = mov.coords[1] + uy * targetLen;
          const delta = Math.hypot(tx - mov.coords[2], ty - mov.coords[3]);
          mov.coords[2] = tx;
          mov.coords[3] = ty;
          return delta;
        }
        if (
          (ref.type === "circle" || ref.type === "arc") &&
          (mov.type === "circle" || mov.type === "arc")
        ) {
          const delta = Math.abs(ref.coords[2] - mov.coords[2]);
          if (fixedIds.has(mov.id)) return delta;
          mov.coords[2] = ref.coords[2];
          return delta;
        }
        return 0;
      }

      case "coincident": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        if (!a || !b) return 0;
        const keyA = typeof data.point_a === "string" ? data.point_a : undefined;
        const keyB = typeof data.point_b === "string" ? data.point_b : undefined;
        const aFixed = fixedIds.has(a.id);
        const bFixed = fixedIds.has(b.id);
        if (aFixed && bFixed) {
          return distance(getAnchorPoint(a, keyA), getAnchorPoint(b, keyB));
        }
        if (bFixed && !aFixed) {
          return moveAnchorPoint(a, keyA, getAnchorPoint(b, keyB));
        }
        return moveAnchorPoint(b, keyB, getAnchorPoint(a, keyA));
      }

      case "midpoint": {
        const pt = working.get(c.entities[0]);
        const line = working.get(c.entities[1]);
        if (!pt || !line || pt.type !== "point" || line.type !== "line") return 0;
        const midX = (line.coords[0] + line.coords[2]) / 2;
        const midY = (line.coords[1] + line.coords[3]) / 2;
        if (!fixedIds.has(pt.id)) {
          const d = Math.hypot(midX - pt.coords[0], midY - pt.coords[1]);
          pt.coords[0] = midX;
          pt.coords[1] = midY;
          return d;
        }
        if (!fixedIds.has(line.id)) {
          return translateWorkingEntity(line, pt.coords[0] - midX, pt.coords[1] - midY);
        }
        return Math.hypot(midX - pt.coords[0], midY - pt.coords[1]);
      }

      case "symmetric": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        const axis = working.get(c.entities[2]);
        if (!a || !b || !axis || axis.type !== "line") return 0;
        const axisA = point(axis.coords[0], axis.coords[1]);
        const axisB = point(axis.coords[2], axis.coords[3]);
        if (distance(axisA, axisB) <= EPS) return 0;
        const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
        const mov = ref === a ? b : a;
        if (ref.type !== mov.type) return 0;
        const nextCoords = mirrorCoords(ref, axisA, axisB);
        let maxDiff = 0;
        for (let i = 0; i < Math.min(mov.coords.length, nextCoords.length); i++) {
          maxDiff = Math.max(maxDiff, Math.abs(mov.coords[i] - nextCoords[i]));
        }
        if (fixedIds.has(mov.id)) return maxDiff;
        mov.coords = nextCoords;
        return maxDiff;
      }

      case "tangent": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        if (!a || !b) return 0;
        const isCircular = (e: Entity2D) => e.type === "circle" || e.type === "arc";
        if (
          (a.type === "line" && isCircular(b)) ||
          (b.type === "line" && isCircular(a))
        ) {
          const line = a.type === "line" ? a : b;
          const circ = a.type === "line" ? b : a;
          const lLen = lineLength(line);
          if (lLen <= EPS) return 0;
          const ux = (line.coords[2] - line.coords[0]) / lLen;
          const uy = (line.coords[3] - line.coords[1]) / lLen;
          const nx = -uy;
          const ny = ux;
          const cx = circ.coords[0];
          const cy = circ.coords[1];
          const r = circ.coords[2];
          const sd = (cx - line.coords[0]) * nx + (cy - line.coords[1]) * ny;
          const sign = sd >= 0 ? 1 : -1;
          const diff = sign * r - sd;
          if (!fixedIds.has(circ.id)) {
            return translateWorkingEntity(circ, nx * diff, ny * diff);
          }
          if (!fixedIds.has(line.id)) {
            return translateWorkingEntity(line, -nx * diff, -ny * diff);
          }
          return Math.abs(diff);
        }
        if (isCircular(a) && isCircular(b)) {
          const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
          const mov = ref === a ? b : a;
          const dx = mov.coords[0] - ref.coords[0];
          const dy = mov.coords[1] - ref.coords[1];
          const d = Math.hypot(dx, dy);
          const rSum = ref.coords[2] + mov.coords[2];
          const rDiff = Math.abs(ref.coords[2] - mov.coords[2]);
          const target =
            rDiff > EPS && d < (rSum + rDiff) / 2 ? rDiff : rSum;
          if (fixedIds.has(mov.id)) {
            return rDiff > EPS
              ? Math.min(Math.abs(d - rSum), Math.abs(d - rDiff))
              : Math.abs(d - rSum);
          }
          const ux = d > EPS ? dx / d : 1;
          const uy = d > EPS ? dy / d : 0;
          const tx = ref.coords[0] + ux * target;
          const ty = ref.coords[1] + uy * target;
          return translateWorkingEntity(mov, tx - mov.coords[0], ty - mov.coords[1]);
        }
        return 0;
      }

      case "dimension_radial": {
        const circ = working.get(c.entities[0]);
        const value = typeof data.value === "number" ? data.value : NaN;
        if (
          !circ ||
          (circ.type !== "circle" && circ.type !== "arc") ||
          !Number.isFinite(value) ||
          value <= 0
        ) {
          return 0;
        }
        const delta = Math.abs(value - circ.coords[2]);
        if (fixedIds.has(circ.id)) return delta;
        circ.coords[2] = value;
        return delta;
      }

      case "dimension_diameter": {
        const circ = working.get(c.entities[0]);
        const value = typeof data.value === "number" ? data.value : NaN;
        if (
          !circ ||
          (circ.type !== "circle" && circ.type !== "arc") ||
          !Number.isFinite(value) ||
          value <= 0
        ) {
          return 0;
        }
        const radius = value / 2;
        const delta = Math.abs(radius - circ.coords[2]);
        if (fixedIds.has(circ.id)) return delta;
        circ.coords[2] = radius;
        return delta;
      }

      case "dimension_linear": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        const value = typeof data.value === "number" ? data.value : NaN;
        if (!a || !b || !Number.isFinite(value) || value <= 0) return 0;
        if (a.id === b.id && a.type === "line") {
          const len = lineLength(a);
          if (fixedIds.has(a.id)) {
            return Math.abs(value - len);
          }
          const ux = len > EPS ? (a.coords[2] - a.coords[0]) / len : 1;
          const uy = len > EPS ? (a.coords[3] - a.coords[1]) / len : 0;
          const tx = a.coords[0] + ux * value;
          const ty = a.coords[1] + uy * value;
          const delta = Math.hypot(tx - a.coords[2], ty - a.coords[3]);
          a.coords[2] = tx;
          a.coords[3] = ty;
          return delta;
        }
        const pA = getAnchorPoint(a);
        const pB = getAnchorPoint(b);
        const v = sub(pB, pA);
        const d = Math.hypot(v.x, v.y);
        const ux = d > EPS ? v.x / d : 1;
        const uy = d > EPS ? v.y / d : 0;
        if (!fixedIds.has(b.id)) {
          return translateWorkingEntity(
            b,
            pA.x + ux * value - pB.x,
            pA.y + uy * value - pB.y,
          );
        }
        if (!fixedIds.has(a.id)) {
          return translateWorkingEntity(
            a,
            pB.x - ux * value - pA.x,
            pB.y - uy * value - pA.y,
          );
        }
        return Math.abs(value - d);
      }

      case "dimension_angular": {
        const a = working.get(c.entities[0]);
        const b = working.get(c.entities[1]);
        const value = typeof data.value === "number" ? data.value : NaN;
        if (!a || !b || a.type !== "line" || b.type !== "line" || !Number.isFinite(value)) {
          return 0;
        }
        const ref = fixedIds.has(b.id) && !fixedIds.has(a.id) ? b : a;
        const mov = ref === a ? b : a;
        const refLen = lineLength(ref);
        const movLen = lineLength(mov);
        if (refLen <= EPS || movLen <= EPS) return 0;
        const angRef = Math.atan2(ref.coords[3] - ref.coords[1], ref.coords[2] - ref.coords[0]);
        const angMov = Math.atan2(mov.coords[3] - mov.coords[1], mov.coords[2] - mov.coords[0]);
        const candPlus = angRef + value;
        const candMinus = angRef - value;
        const dPlus = Math.abs(Math.atan2(Math.sin(angMov - candPlus), Math.cos(angMov - candPlus)));
        const dMinus = Math.abs(Math.atan2(Math.sin(angMov - candMinus), Math.cos(angMov - candMinus)));
        const targetAng = dPlus <= dMinus ? candPlus : candMinus;
        const tx = mov.coords[0] + movLen * Math.cos(targetAng);
        const ty = mov.coords[1] + movLen * Math.sin(targetAng);
        const delta = Math.hypot(tx - mov.coords[2], ty - mov.coords[3]);
        if (fixedIds.has(mov.id)) return delta;
        mov.coords[2] = tx;
        mov.coords[3] = ty;
        return delta;
      }

      default:
        return 0;
    }
  }
}
