import { randomUUID } from "node:crypto";
import type {
  AssemblyComponent, AssemblyMate, AssemblyRecord, AssemblyState, ExplodedViewRecord,
} from "./types.js";
import type { BoundingBox3D } from "../utils/solidMetrics.js";
import { fastClone, snapZero } from "../utils/common.js";

type Vec3 = [number, number, number];
type Mat3 = [Vec3, Vec3, Vec3];
export type LocalBBoxResolver = (ref: string) => BoundingBox3D | undefined;

const snap = (n: number) => snapZero(n, 1e-11);
const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
const normalize3 = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l <= 1e-12 ? [0, 0, 1] : [v[0] / l, v[1] / l, v[2] / l];
};
const matVec3 = (m: Mat3, v: Vec3): Vec3 => [dot3(m[0], v), dot3(m[1], v), dot3(m[2], v)];
const matMul3 = (a: Mat3, b: Mat3): Mat3 =>
  [0, 1, 2].map((i) => [0, 1, 2].map((j) => a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j])) as Mat3;

function eulerToMatrix([rx, ry, rz]: readonly [number, number, number]): Mat3 {
  const [sx, cx, sy, cy, sz, cz] = [Math.sin(rx), Math.cos(rx), Math.sin(ry), Math.cos(ry), Math.sin(rz), Math.cos(rz)];
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

function axisAngleToMatrix(axis: Vec3, angle: number): Mat3 {
  const [x, y, z] = normalize3(axis), c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
}

function matrixToEuler(m: Mat3): Vec3 {
  const ry = Math.asin(Math.max(-1, Math.min(1, -m[2][0])));
  return Math.abs(Math.cos(ry)) > 1e-6
    ? [snap(Math.atan2(m[2][1], m[2][2])), snap(ry), snap(Math.atan2(m[1][0], m[0][0]))]
    : [snap(Math.atan2(-m[1][2], m[1][1])), snap(ry), 0];
}

function alignComponentDir(comp: AssemblyComponent, from: Vec3, to: Vec3): void {
  const a = normalize3(from), b = normalize3(to);
  const d = Math.max(-1, Math.min(1, dot3(a, b)));
  if (d > 1 - 1e-9) return;
  const delta = d < -1 + 1e-9
    ? axisAngleToMatrix(Math.abs(a[2]) < 0.9 ? cross3(a, [0, 0, 1]) : cross3(a, [1, 0, 0]), Math.PI)
    : axisAngleToMatrix(cross3(a, b), Math.acos(d));
  comp.rotation = matrixToEuler(matMul3(delta, eulerToMatrix(comp.rotation)));
}

const DIR_MAP: Record<string, { axis: 0 | 1 | 2; sign: -1 | 1 }> = {
  left: { axis: 0, sign: -1 }, "-x": { axis: 0, sign: -1 },
  right: { axis: 0, sign: 1 }, "+x": { axis: 0, sign: 1 }, x: { axis: 0, sign: 1 },
  front: { axis: 1, sign: -1 }, "-y": { axis: 1, sign: -1 },
  back: { axis: 1, sign: 1 }, "+y": { axis: 1, sign: 1 }, y: { axis: 1, sign: 1 },
  bottom: { axis: 2, sign: -1 }, "-z": { axis: 2, sign: -1 },
  top: { axis: 2, sign: 1 }, "+z": { axis: 2, sign: 1 }, z: { axis: 2, sign: 1 },
};

function getWorldFeature(comp: AssemblyComponent, bbox: BoundingBox3D, feature: string | undefined, onFace: boolean) {
  const spec = (feature && DIR_MAP[feature]) || { axis: 2 as const, sign: 1 as const };
  const localPt: Vec3 = [(bbox.min[0] + bbox.max[0]) / 2, (bbox.min[1] + bbox.max[1]) / 2, (bbox.min[2] + bbox.max[2]) / 2];
  if (onFace) localPt[spec.axis] = spec.sign < 0 ? bbox.min[spec.axis] : bbox.max[spec.axis];
  const localDir: Vec3 = [0, 0, 0];
  localDir[spec.axis] = spec.sign;
  const rot = eulerToMatrix(comp.rotation), wp = matVec3(rot, localPt);
  return {
    point: [wp[0] + comp.position[0], wp[1] + comp.position[1], wp[2] + comp.position[2]] as Vec3,
    dir: normalize3(matVec3(rot, localDir)),
  };
}

function parseMateRef(raw: string): { componentId: string; feature?: string } {
  const s = raw.trim(), i = s.indexOf(":");
  return i === -1 ? { componentId: s } : { componentId: s.slice(0, i), feature: s.slice(i + 1).toLowerCase() };
}

const refsComp = (ref: string, id: string) => ref === id || ref.startsWith(`${id}:`);
const EMPTY_BBOX: BoundingBox3D = { min: [0, 0, 0], max: [0, 0, 0] };

export class AssemblyManager {
  private readonly assemblies = new Map<string, AssemblyRecord>();

  private requireAssembly(id: string): AssemblyRecord {
    const asm = this.assemblies.get(id);
    if (!asm) throw new Error(`Assembly not found: ${id}`);
    return asm;
  }

  exportState(): AssemblyState { return { assemblies: Array.from(this.assemblies.values(), fastClone) }; }

  restoreState(state: AssemblyState): void {
    this.assemblies.clear();
    for (const asm of state.assemblies) this.assemblies.set(asm.id, fastClone(asm));
  }

  createAssembly(name: string): AssemblyRecord {
    const asm: AssemblyRecord = { id: randomUUID(), name, components: [], mates: [], explodedViews: [] };
    this.assemblies.set(asm.id, asm);
    return fastClone(asm);
  }

  listAssemblies(): AssemblyRecord[] { return Array.from(this.assemblies.values(), fastClone); }
  getAssembly(id: string): AssemblyRecord | undefined { const a = this.assemblies.get(id); return a ? fastClone(a) : undefined; }
  /** Fast no-clone internal lookup (treat result as read-only). */
  getAssemblyRef(id: string): AssemblyRecord | undefined { return this.assemblies.get(id); }

  addComponent(assemblyId: string, ref: string, position: Vec3, rotation: Vec3): AssemblyComponent {
    const comp: AssemblyComponent = {
      id: randomUUID(), ref, position: [position[0], position[1], position[2]], rotation: [rotation[0], rotation[1], rotation[2]],
    };
    this.requireAssembly(assemblyId).components.push(comp);
    return fastClone(comp);
  }

  removeComponent(assemblyId: string, instanceId: string): boolean {
    const asm = this.requireAssembly(assemblyId);
    const before = asm.components.length;
    asm.components = asm.components.filter((c) => c.id !== instanceId);
    if (before === asm.components.length) return false;
    asm.mates = asm.mates.filter((m) => !refsComp(m.a, instanceId) && !refsComp(m.b, instanceId));
    for (const view of asm.explodedViews) {
      view.steps = view.steps
        .map((step) => ({ ...step, componentIds: step.componentIds.filter((cid) => cid !== instanceId) }))
        .filter((step) => step.componentIds.length > 0);
    }
    return true;
  }

  addMate(assemblyId: string, type: string, a: string, b: string, value?: number, resolveBBox?: LocalBBoxResolver): AssemblyMate {
    const asm = this.requireAssembly(assemblyId);
    const pA = parseMateRef(a), pB = parseMateRef(b);
    const compA = asm.components.find((c) => c.id === pA.componentId);
    if (!compA) throw new Error(`Mate component A not found in assembly: ${pA.componentId}`);
    const compB = asm.components.find((c) => c.id === pB.componentId);
    if (!compB) throw new Error(`Mate component B not found in assembly: ${pB.componentId}`);
    if (compA.id === compB.id) throw new Error(`Cannot mate a component to itself: ${compA.id}`);
    if ((type === "distance" || type === "angle") && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Mate type "${type}" requires a finite numeric value`);
    }
    const mate: AssemblyMate = { id: randomUUID(), type, a, b, value };
    asm.mates.push(mate);
    this.solveMateConstraint(compA, pA.feature, compB, pB.feature, type, value, resolveBBox);
    return fastClone(mate);
  }

  private solveMateConstraint(
    compA: AssemblyComponent, featureA: string | undefined,
    compB: AssemblyComponent, featureB: string | undefined,
    type: string, value: number | undefined, resolveBBox?: LocalBBoxResolver,
  ): void {
    const bboxA = resolveBBox?.(compA.ref) ?? EMPTY_BBOX;
    const bboxB = resolveBBox?.(compB.ref) ?? EMPTY_BBOX;

    if (type === "coincident" || type === "distance") {
      const pA = getWorldFeature(compA, bboxA, featureA ?? "top", true);
      let pB = getWorldFeature(compB, bboxB, featureB ?? "bottom", true);
      const target: Vec3 = [-pA.dir[0], -pA.dir[1], -pA.dir[2]];
      if (dot3(pB.dir, target) < 1 - 1e-6) {
        alignComponentDir(compB, pB.dir, target);
        pB = getWorldFeature(compB, bboxB, featureB ?? "bottom", true);
      }
      const gap = dot3([pB.point[0] - pA.point[0], pB.point[1] - pA.point[1], pB.point[2] - pA.point[2]], pA.dir);
      const shift = (type === "distance" ? (value ?? 0) : 0) - gap;
      compB.position = [snap(compB.position[0] + pA.dir[0] * shift), snap(compB.position[1] + pA.dir[1] * shift), snap(compB.position[2] + pA.dir[2] * shift)];
    } else if (type === "concentric") {
      const axA = getWorldFeature(compA, bboxA, featureA ?? "z", false);
      let axB = getWorldFeature(compB, bboxB, featureB ?? "z", false);
      const d = dot3(axB.dir, axA.dir);
      if (Math.abs(d) < 1 - 1e-6) {
        alignComponentDir(compB, axB.dir, d >= 0 ? axA.dir : [-axA.dir[0], -axA.dir[1], -axA.dir[2]]);
        axB = getWorldFeature(compB, bboxB, featureB ?? "z", false);
      }
      const diff: Vec3 = [axA.point[0] - axB.point[0], axA.point[1] - axB.point[1], axA.point[2] - axB.point[2]];
      const along = dot3(diff, axA.dir);
      compB.position = [
        snap(compB.position[0] + diff[0] - axA.dir[0] * along),
        snap(compB.position[1] + diff[1] - axA.dir[1] * along),
        snap(compB.position[2] + diff[2] - axA.dir[2] * along),
      ];
    } else if (type === "parallel") {
      const pA = getWorldFeature(compA, bboxA, featureA ?? "top", true);
      const pB = getWorldFeature(compB, bboxB, featureB ?? "top", true);
      const d = dot3(pB.dir, pA.dir);
      if (Math.abs(d) < 1 - 1e-6) alignComponentDir(compB, pB.dir, d >= 0 ? pA.dir : [-pA.dir[0], -pA.dir[1], -pA.dir[2]]);
    } else if (type === "angle") {
      const pA = getWorldFeature(compA, bboxA, featureA ?? "front", true);
      const pB = getWorldFeature(compB, bboxB, featureB ?? "front", true);
      let rotAxis = cross3(pA.dir, pB.dir);
      if (Math.hypot(...rotAxis) <= 1e-6) rotAxis = Math.abs(pA.dir[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      alignComponentDir(compB, pB.dir, normalize3(matVec3(axisAngleToMatrix(rotAxis, ((value ?? 0) * Math.PI) / 180), pA.dir)));
    }
  }

  getComponent(assemblyId: string, instanceId: string): AssemblyComponent | undefined {
    const comp = this.assemblies.get(assemblyId)?.components.find((c) => c.id === instanceId);
    return comp ? fastClone(comp) : undefined;
  }

  setComponentFlexible(assemblyId: string, instanceId: string, flexible: boolean): AssemblyComponent {
    const comp = this.requireAssembly(assemblyId).components.find((c) => c.id === instanceId);
    if (!comp) throw new Error(`Component not found: ${instanceId}`);
    comp.flexible = flexible;
    return fastClone(comp);
  }

  createExplodedView(assemblyId: string, name: string): ExplodedViewRecord {
    const view: ExplodedViewRecord = { id: randomUUID(), name, steps: [] };
    this.requireAssembly(assemblyId).explodedViews.push(view);
    return fastClone(view);
  }

  addExplodeStep(assemblyId: string, viewId: string, componentIds: string[], direction: Vec3, distance: number): ExplodedViewRecord {
    const asm = this.requireAssembly(assemblyId);
    const view = asm.explodedViews.find((v) => v.id === viewId);
    if (!view) throw new Error(`Exploded view not found: ${viewId}`);
    const dirLen = Math.hypot(direction[0], direction[1], direction[2]);
    if (!Number.isFinite(dirLen) || dirLen <= 1e-12) throw new Error("Explode step direction must be a non-zero vector");
    if (!Number.isFinite(distance) || distance <= 0) throw new Error("Explode step distance must be positive");
    const validIds = new Set(asm.components.map((c) => c.id));
    for (const cid of componentIds) {
      if (!validIds.has(cid)) throw new Error(`Explode step references unknown component: ${cid}`);
    }
    view.steps.push({
      componentIds: [...componentIds],
      direction: [snap(direction[0] / dirLen), snap(direction[1] / dirLen), snap(direction[2] / dirLen)],
      distance,
    });
    return fastClone(view);
  }
}
