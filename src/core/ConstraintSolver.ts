import { randomUUID } from "node:crypto";
import type { ConstraintRecord, Entity, Entity2D } from "./types.js";
import type { SceneGraph } from "./SceneGraph.js";
import { ParametricEngine } from "./ParametricEngine.js";
import { cloneEntityFast, DEFAULT_LAYER } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  coordsFromPoints, distance, mirrorPointAcrossLine, normalizeAngle,
  point, pointsFromCoords, sub, type Point2D,
} from "../utils/math2d.js";

const EPS = 1e-9;
const EMPTY_SOLVE: SolveResult = { converged: true, iterations: 0, maxResidual: 0, updatedEntityIds: [] };

export interface SolveResult { converged: boolean; iterations: number; maxResidual: number; updatedEntityIds: string[]; }

const isCircular = (e: Entity2D): boolean => e.type === "circle" || e.type === "arc";
const lineLength = (e: Entity2D): number => Math.hypot(e.coords[2] - e.coords[0], e.coords[3] - e.coords[1]);
const lineUnit = (e: Entity2D): [number, number, number] => {
  const len = lineLength(e);
  return len > EPS ? [(e.coords[2] - e.coords[0]) / len, (e.coords[3] - e.coords[1]) / len, len] : [1, 0, len];
};
const pickRefMov = (a: Entity2D, b: Entity2D, fixedIds: ReadonlySet<string>): [Entity2D, Entity2D] =>
  fixedIds.has(b.id) && !fixedIds.has(a.id) ? [b, a] : [a, b];

function setLineEnd(line: Entity2D, tx: number, ty: number, fixedIds: ReadonlySet<string>): number {
  const delta = Math.hypot(tx - line.coords[2], ty - line.coords[3]);
  if (!fixedIds.has(line.id)) [line.coords[2], line.coords[3]] = [tx, ty];
  return delta;
}

function getAnchorPoint(entity: Entity2D, key?: string): Point2D {
  const k = (key ?? "").toLowerCase();
  const c = entity.coords;
  if (entity.type === "line") {
    if (k === "end" || k === "p2" || k === "1") return point(c[2], c[3]);
    if (k === "mid" || k === "midpoint") return point((c[0] + c[2]) / 2, (c[1] + c[3]) / 2);
    return point(c[0], c[1]);
  }
  if (entity.type === "arc" && (k === "start" || k === "end")) {
    const a = k === "start" ? c[3] : c[4];
    return point(c[0] + c[2] * Math.cos(a), c[1] + c[2] * Math.sin(a));
  }
  return entity.type === "rectangle" && k === "center"
    ? point(c[0] + c[2] / 2, c[1] + c[3] / 2)
    : point(c[0] ?? 0, c[1] ?? 0);
}

function translateWorkingEntity(entity: Entity2D, dx: number, dy: number): number {
  const delta = Math.hypot(dx, dy);
  if (delta <= 1e-12) return 0;
  if (entity.type === "point" || entity.type === "line" || entity.type === "polygon" || entity.type === "polyline" || entity.type === "spline") {
    for (let i = 0; i + 1 < entity.coords.length; i += 2) {
      entity.coords[i] += dx;
      entity.coords[i + 1] += dy;
    }
  } else if (entity.coords.length >= 2) {
    entity.coords[0] += dx;
    entity.coords[1] += dy;
  }
  return delta;
}

function moveAnchorPoint(entity: Entity2D, key: string | undefined, target: Point2D): number {
  const k = (key ?? "").toLowerCase();
  if (entity.type === "line") {
    const idx = k === "end" || k === "p2" || k === "1" ? 2 : (k === "start" || k === "p1" || k === "0" || k === "" ? 0 : -1);
    if (idx >= 0) {
      const d = Math.hypot(target.x - entity.coords[idx], target.y - entity.coords[idx + 1]);
      [entity.coords[idx], entity.coords[idx + 1]] = [target.x, target.y];
      return d;
    }
  }
  const cur = getAnchorPoint(entity, key);
  return translateWorkingEntity(entity, target.x - cur.x, target.y - cur.y);
}

function mirrorCoords(entity: Entity2D, axisA: Point2D, axisB: Point2D): number[] {
  const mir = (p: Point2D) => mirrorPointAcrossLine(p, axisA, axisB);
  const c = entity.coords;
  switch (entity.type) {
    case "point": case "line": case "polygon": case "polyline": case "spline":
      return coordsFromPoints(pointsFromCoords(c).map(mir));
    case "circle": { const ctr = mir(point(c[0], c[1])); return [ctr.x, ctr.y, c[2]]; }
    case "arc": {
      const ctr = mir(point(c[0], c[1]));
      const s = mir(point(c[0] + c[2] * Math.cos(c[3]), c[1] + c[2] * Math.sin(c[3])));
      const e = mir(point(c[0] + c[2] * Math.cos(c[4]), c[1] + c[2] * Math.sin(c[4])));
      return [ctr.x, ctr.y, c[2], normalizeAngle(Math.atan2(e.y - ctr.y, e.x - ctr.x)), normalizeAngle(Math.atan2(s.y - ctr.y, s.x - ctr.x))];
    }
    case "ellipse": {
      const rot = c[4] ?? 0;
      const ctr = mir(point(c[0], c[1]));
      const tip = mir(point(c[0] + c[2] * Math.cos(rot), c[1] + c[2] * Math.sin(rot)));
      return [ctr.x, ctr.y, c[2], c[3], normalizeAngle(Math.atan2(tip.y - ctr.y, tip.x - ctr.x))];
    }
    case "rectangle": {
      const [x, y, w, h] = c;
      const pts = [point(x, y), point(x + w, y), point(x + w, y + h), point(x, y + h)].map(mir);
      const [minX, maxX] = [Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x))];
      const [minY, maxY] = [Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y))];
      return [minX, minY, maxX - minX, maxY - minY];
    }
    default: return [...c];
  }
}

export class ConstraintSolver {
  constructor(private readonly parametricEngine: ParametricEngine, private readonly sceneGraph?: SceneGraph) {}

  private snapshotReferencedEntities(extraIds?: readonly string[]): Map<string, Entity> {
    const prev = new Map<string, Entity>();
    if (!this.sceneGraph) return prev;
    const ids = new Set<string>(extraIds ?? []);
    for (const c of this.parametricEngine.listConstraints()) c.entities.forEach((id) => ids.add(id));
    for (const id of ids) {
      const ent = this.sceneGraph.getEntityRef(id);
      if (ent && is2dEntity(ent)) prev.set(id, cloneEntityFast(ent));
    }
    return prev;
  }

  private restoreEntities(prev: Map<string, Entity>, ids?: readonly string[]): void {
    if (!this.sceneGraph || prev.size === 0) return;
    const list = ids ? ids.map((id) => prev.get(id)).filter((e): e is Entity => e !== undefined) : Array.from(prev.values());
    if (list.length > 0) this.sceneGraph.replaceEntities(list);
  }

  addConstraint(type: string, entities: string[], data?: Record<string, unknown>): ConstraintRecord {
    const prevEntities = this.snapshotReferencedEntities(entities);
    const record = this.parametricEngine.addConstraint({ id: randomUUID(), type, entities: [...entities], data });
    if (this.sceneGraph) {
      try {
        const result = this.solveAll();
        if (!result.converged) {
          throw new Error(
            `Constraint "${type}" cannot be satisfied on fixed/locked or conflicting geometry (residual=${result.maxResidual.toFixed(6)})`,
          );
        }
      } catch (err) {
        this.parametricEngine.deleteConstraint(record.id);
        this.restoreEntities(prevEntities);
        throw err;
      }
    }
    return record;
  }

  listConstraints(): ConstraintRecord[] {
    return this.parametricEngine.listConstraints();
  }

  applyParameterUpdate(parameterName: string, newValue: number): SolveResult {
    const prevConstraints: ConstraintRecord[] = [];
    const prevEntities = this.snapshotReferencedEntities();
    let updatedAny = false;
    for (const c of this.parametricEngine.listConstraints()) {
      const data = c.data ?? {};
      const linked = typeof data.parameter === "string" ? data.parameter : typeof data.label === "string" ? data.label : undefined;
      if (linked === parameterName) {
        prevConstraints.push(c);
        this.parametricEngine.updateConstraint({ ...c, data: { ...data, value: newValue } });
        updatedAny = true;
      }
    }
    if (!updatedAny && !this.sceneGraph) return { ...EMPTY_SOLVE };
    const result = this.solveAll();
    if (!result.converged) {
      for (const prev of prevConstraints) this.parametricEngine.updateConstraint(prev);
      this.restoreEntities(prevEntities, result.updatedEntityIds);
      return { ...result, updatedEntityIds: [] };
    }
    return result;
  }

  solveAll(maxIterations = 40, tolerance = 1e-6): SolveResult {
    const constraints = this.sceneGraph ? this.parametricEngine.listConstraints() : [];
    if (!this.sceneGraph || constraints.length === 0) return { ...EMPTY_SOLVE };

    const fixedIds = new Set<string>();
    const layers = this.sceneGraph.getLayers();
    const working = new Map<string, Entity2D>();
    const originalCoords = new Map<string, number[]>();
    for (const c of constraints) {
      if (c.type === "fixed") c.entities.forEach((id) => fixedIds.add(id));
      for (const id of c.entities) {
        if (working.has(id)) continue;
        const ent = this.sceneGraph.getEntityRef(id);
        if (ent && is2dEntity(ent)) {
          const cloned = cloneEntityFast(ent) as Entity2D;
          working.set(id, cloned);
          originalCoords.set(id, cloned.coords.slice());
          if (layers.get(cloned.layer ?? DEFAULT_LAYER)?.locked) fixedIds.add(id);
        }
      }
    }

    let iterations = 0;
    let maxResidual = 0;
    for (let iter = 0; iter < maxIterations; iter++) {
      iterations = iter + 1;
      maxResidual = 0;
      for (const c of constraints) maxResidual = Math.max(maxResidual, this.projectConstraint(c, working, fixedIds));
      if (maxResidual <= tolerance) break;
    }

    const changed: Entity[] = [];
    for (const [id, ent] of working) {
      const orig = originalCoords.get(id)!;
      if (orig.length !== ent.coords.length || orig.some((v, i) => Math.abs(v - ent.coords[i]) > EPS)) changed.push(ent);
    }
    if (changed.length > 0) this.sceneGraph.replaceEntities(changed);
    return { converged: maxResidual <= tolerance, iterations, maxResidual, updatedEntityIds: changed.map((e) => e.id) };
  }

  private projectConstraint(c: ConstraintRecord, working: Map<string, Entity2D>, fixedIds: ReadonlySet<string>): number {
    const data = c.data ?? {};
    const a = working.get(c.entities[0]);
    const b = working.get(c.entities[1]);

    switch (c.type) {
      case "fixed": return 0;
      case "horizontal": case "vertical": {
        if (!a || a.type !== "line") return 0;
        const len = lineLength(a);
        if (len <= EPS) return 0;
        const isVert = c.type === "vertical";
        if (fixedIds.has(a.id)) return Math.abs(isVert ? a.coords[2] - a.coords[0] : a.coords[3] - a.coords[1]);
        const dir = isVert ? (a.coords[3] >= a.coords[1] ? 1 : -1) : (a.coords[2] >= a.coords[0] ? 1 : -1);
        return setLineEnd(a, isVert ? a.coords[0] : a.coords[0] + dir * len, isVert ? a.coords[1] + dir * len : a.coords[1], fixedIds);
      }
      case "parallel": case "perpendicular": {
        if (!a || !b || a.type !== "line" || b.type !== "line") return 0;
        const [ref, mov] = pickRefMov(a, b, fixedIds);
        const [ux, uy, refLen] = lineUnit(ref);
        const movLen = lineLength(mov);
        if (refLen <= EPS || movLen <= EPS) return 0;
        const [dx, dy] = c.type === "perpendicular" ? [-uy, ux] : [ux, uy];
        const sign = (mov.coords[2] - mov.coords[0]) * dx + (mov.coords[3] - mov.coords[1]) * dy >= 0 ? 1 : -1;
        return setLineEnd(mov, mov.coords[0] + sign * movLen * dx, mov.coords[1] + sign * movLen * dy, fixedIds);
      }
      case "concentric": {
        if (!a || !b) return 0;
        const [ref, mov] = pickRefMov(a, b, fixedIds);
        const [dx, dy] = [ref.coords[0] - mov.coords[0], ref.coords[1] - mov.coords[1]];
        return fixedIds.has(mov.id) ? Math.hypot(dx, dy) : translateWorkingEntity(mov, dx, dy);
      }
      case "equal": {
        if (!a || !b) return 0;
        const [ref, mov] = pickRefMov(a, b, fixedIds);
        if (ref.type === "line" && mov.type === "line") {
          const targetLen = lineLength(ref);
          const [ux, uy, curLen] = lineUnit(mov);
          if (fixedIds.has(mov.id)) return Math.abs(targetLen - curLen);
          return setLineEnd(mov, mov.coords[0] + ux * targetLen, mov.coords[1] + uy * targetLen, fixedIds);
        }
        if (isCircular(ref) && isCircular(mov)) {
          const delta = Math.abs(ref.coords[2] - mov.coords[2]);
          if (!fixedIds.has(mov.id)) mov.coords[2] = ref.coords[2];
          return delta;
        }
        return 0;
      }
      case "coincident": {
        if (!a || !b) return 0;
        const [keyA, keyB] = [typeof data.point_a === "string" ? data.point_a : undefined, typeof data.point_b === "string" ? data.point_b : undefined];
        const [aFix, bFix] = [fixedIds.has(a.id), fixedIds.has(b.id)];
        if (aFix && bFix) return distance(getAnchorPoint(a, keyA), getAnchorPoint(b, keyB));
        return bFix && !aFix ? moveAnchorPoint(a, keyA, getAnchorPoint(b, keyB)) : moveAnchorPoint(b, keyB, getAnchorPoint(a, keyA));
      }
      case "midpoint": {
        if (!a || !b || a.type !== "point" || b.type !== "line") return 0;
        const [midX, midY] = [(b.coords[0] + b.coords[2]) / 2, (b.coords[1] + b.coords[3]) / 2];
        if (!fixedIds.has(a.id)) return translateWorkingEntity(a, midX - a.coords[0], midY - a.coords[1]);
        if (!fixedIds.has(b.id)) return translateWorkingEntity(b, a.coords[0] - midX, a.coords[1] - midY);
        return Math.hypot(midX - a.coords[0], midY - a.coords[1]);
      }
      case "symmetric": {
        const axis = working.get(c.entities[2]);
        if (!a || !b || !axis || axis.type !== "line") return 0;
        const [axisA, axisB] = [point(axis.coords[0], axis.coords[1]), point(axis.coords[2], axis.coords[3])];
        if (distance(axisA, axisB) <= EPS) return 0;
        const [ref, mov] = pickRefMov(a, b, fixedIds);
        if (ref.type !== mov.type) return 0;
        const next = mirrorCoords(ref, axisA, axisB);
        let maxDiff = 0;
        for (let i = 0; i < Math.min(mov.coords.length, next.length); i++) maxDiff = Math.max(maxDiff, Math.abs(mov.coords[i] - next[i]));
        if (!fixedIds.has(mov.id)) mov.coords = next;
        return maxDiff;
      }
      case "tangent": {
        if (!a || !b) return 0;
        if ((a.type === "line" && isCircular(b)) || (b.type === "line" && isCircular(a))) {
          const [line, circ] = a.type === "line" ? [a, b] : [b, a];
          const [ux, uy, lLen] = lineUnit(line);
          if (lLen <= EPS) return 0;
          const [nx, ny] = [-uy, ux];
          const sd = (circ.coords[0] - line.coords[0]) * nx + (circ.coords[1] - line.coords[1]) * ny;
          const diff = (sd >= 0 ? 1 : -1) * circ.coords[2] - sd;
          if (!fixedIds.has(circ.id)) return translateWorkingEntity(circ, nx * diff, ny * diff);
          if (!fixedIds.has(line.id)) return translateWorkingEntity(line, -nx * diff, -ny * diff);
          return Math.abs(diff);
        }
        if (isCircular(a) && isCircular(b)) {
          const [ref, mov] = pickRefMov(a, b, fixedIds);
          const [dx, dy] = [mov.coords[0] - ref.coords[0], mov.coords[1] - ref.coords[1]];
          const d = Math.hypot(dx, dy);
          const [rSum, rDiff] = [ref.coords[2] + mov.coords[2], Math.abs(ref.coords[2] - mov.coords[2])];
          if (fixedIds.has(mov.id)) return rDiff > EPS ? Math.min(Math.abs(d - rSum), Math.abs(d - rDiff)) : Math.abs(d - rSum);
          const target = rDiff > EPS && d < (rSum + rDiff) / 2 ? rDiff : rSum;
          const [ux, uy] = d > EPS ? [dx / d, dy / d] : [1, 0];
          return translateWorkingEntity(mov, ref.coords[0] + ux * target - mov.coords[0], ref.coords[1] + uy * target - mov.coords[1]);
        }
        return 0;
      }
      case "dimension_radial": case "dimension_diameter": {
        const value = typeof data.value === "number" ? data.value : NaN;
        if (!a || !isCircular(a) || !Number.isFinite(value) || value <= 0) return 0;
        const radius = c.type === "dimension_diameter" ? value / 2 : value;
        const delta = Math.abs(radius - a.coords[2]);
        if (!fixedIds.has(a.id)) a.coords[2] = radius;
        return delta;
      }
      case "dimension_linear": {
        const value = typeof data.value === "number" ? data.value : NaN;
        if (!a || !b || !Number.isFinite(value) || value <= 0) return 0;
        if (a.id === b.id && a.type === "line") {
          const [ux, uy, len] = lineUnit(a);
          return fixedIds.has(a.id) ? Math.abs(value - len) : setLineEnd(a, a.coords[0] + ux * value, a.coords[1] + uy * value, fixedIds);
        }
        const [pA, pB] = [getAnchorPoint(a), getAnchorPoint(b)];
        const v = sub(pB, pA);
        const d = Math.hypot(v.x, v.y);
        const [ux, uy] = d > EPS ? [v.x / d, v.y / d] : [1, 0];
        if (!fixedIds.has(b.id)) return translateWorkingEntity(b, pA.x + ux * value - pB.x, pA.y + uy * value - pB.y);
        if (!fixedIds.has(a.id)) return translateWorkingEntity(a, pB.x - ux * value - pA.x, pB.y - uy * value - pA.y);
        return Math.abs(value - d);
      }
      case "dimension_angular": {
        const value = typeof data.value === "number" ? data.value : NaN;
        if (!a || !b || a.type !== "line" || b.type !== "line" || !Number.isFinite(value)) return 0;
        const [ref, mov] = pickRefMov(a, b, fixedIds);
        const [refLen, movLen] = [lineLength(ref), lineLength(mov)];
        if (refLen <= EPS || movLen <= EPS) return 0;
        const angRef = Math.atan2(ref.coords[3] - ref.coords[1], ref.coords[2] - ref.coords[0]);
        const angMov = Math.atan2(mov.coords[3] - mov.coords[1], mov.coords[2] - mov.coords[0]);
        const angDiff = (x: number) => Math.abs(Math.atan2(Math.sin(angMov - x), Math.cos(angMov - x)));
        const targetAng = angDiff(angRef + value) <= angDiff(angRef - value) ? angRef + value : angRef - value;
        return setLineEnd(mov, mov.coords[0] + movLen * Math.cos(targetAng), mov.coords[1] + movLen * Math.sin(targetAng), fixedIds);
      }
      default: return 0;
    }
  }
}
