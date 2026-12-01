import { randomUUID } from "node:crypto";
import type {
  AssemblyComponent,
  AssemblyMate,
  AssemblyRecord,
  AssemblyState,
  ExplodedViewRecord,
} from "./types.js";
import type { BoundingBox3D } from "../utils/solidMetrics.js";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function snapZero(n: number): number {
  return Math.abs(n) < 1e-11 ? 0 : n;
}

type Vec3 = [number, number, number];
type Mat3 = [Vec3, Vec3, Vec3];

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function len3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function normalize3(v: Vec3): Vec3 {
  const l = len3(v);
  if (l <= 1e-12) return [0, 0, 1];
  return [v[0] / l, v[1] / l, v[2] / l];
}

function eulerToMatrix(rotation: readonly [number, number, number]): Mat3 {
  const [rx, ry, rz] = rotation;
  const [sx, cx] = [Math.sin(rx), Math.cos(rx)];
  const [sy, cy] = [Math.sin(ry), Math.cos(ry)];
  const [sz, cz] = [Math.sin(rz), Math.cos(rz)];

  // Matches rotatePoint order: Rx then Ry then Rz => R = Rz * Ry * Rx
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

function matMul3(a: Mat3, b: Mat3): Mat3 {
  const out: Mat3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
    }
  }
  return out;
}

function matVec3(m: Mat3, v: Vec3): Vec3 {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function axisAngleToMatrix(axis: Vec3, angle: number): Mat3 {
  const [x, y, z] = normalize3(axis);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
}

function matrixToEuler(m: Mat3): [number, number, number] {
  // Inverse of R = Rz * Ry * Rx: m[2][0] = -sin(ry)
  const sinRy = Math.max(-1, Math.min(1, -m[2][0]));
  const ry = Math.asin(sinRy);
  let rx: number;
  let rz: number;
  if (Math.abs(Math.cos(ry)) > 1e-6) {
    rx = Math.atan2(m[2][1], m[2][2]);
    rz = Math.atan2(m[1][0], m[0][0]);
  } else {
    rx = Math.atan2(-m[1][2], m[1][1]);
    rz = 0;
  }
  return [snapZero(rx), snapZero(ry), snapZero(rz)];
}

function rotationBetweenVectors(from: Vec3, to: Vec3): Mat3 {
  const a = normalize3(from);
  const b = normalize3(to);
  const d = Math.max(-1, Math.min(1, dot3(a, b)));
  if (d > 1 - 1e-9) {
    return [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ];
  }
  if (d < -1 + 1e-9) {
    // 180 deg rotation around an axis perpendicular to a
    const perp = Math.abs(a[2]) < 0.9 ? cross3(a, [0, 0, 1]) : cross3(a, [1, 0, 0]);
    return axisAngleToMatrix(perp, Math.PI);
  }
  const axis = cross3(a, b);
  const angle = Math.acos(d);
  return axisAngleToMatrix(axis, angle);
}

export type LocalBBoxResolver = (ref: string) => BoundingBox3D | undefined;

function parseMateReference(raw: string): { componentId: string; feature?: string } {
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    return { componentId: trimmed };
  }
  return {
    componentId: trimmed.slice(0, colonIdx),
    feature: trimmed.slice(colonIdx + 1).toLowerCase(),
  };
}

function getLocalFacePlane(
  bbox: BoundingBox3D,
  feature: string | undefined,
): { point: Vec3; normal: Vec3 } {
  const mx = (bbox.min[0] + bbox.max[0]) / 2;
  const my = (bbox.min[1] + bbox.max[1]) / 2;
  const mz = (bbox.min[2] + bbox.max[2]) / 2;
  switch (feature) {
    case "left":
    case "-x":
      return { point: [bbox.min[0], my, mz], normal: [-1, 0, 0] };
    case "right":
    case "+x":
    case "x":
      return { point: [bbox.max[0], my, mz], normal: [1, 0, 0] };
    case "front":
    case "-y":
      return { point: [mx, bbox.min[1], mz], normal: [0, -1, 0] };
    case "back":
    case "+y":
    case "y":
      return { point: [mx, bbox.max[1], mz], normal: [0, 1, 0] };
    case "bottom":
    case "-z":
      return { point: [mx, my, bbox.min[2]], normal: [0, 0, -1] };
    case "top":
    case "+z":
    case "z":
    default:
      return { point: [mx, my, bbox.max[2]], normal: [0, 0, 1] };
  }
}

function getLocalAxisRay(
  bbox: BoundingBox3D,
  feature: string | undefined,
): { point: Vec3; dir: Vec3 } {
  const center: Vec3 = [
    (bbox.min[0] + bbox.max[0]) / 2,
    (bbox.min[1] + bbox.max[1]) / 2,
    (bbox.min[2] + bbox.max[2]) / 2,
  ];
  switch (feature) {
    case "x":
    case "+x":
    case "right":
      return { point: center, dir: [1, 0, 0] };
    case "-x":
    case "left":
      return { point: center, dir: [-1, 0, 0] };
    case "y":
    case "+y":
    case "back":
      return { point: center, dir: [0, 1, 0] };
    case "-y":
    case "front":
      return { point: center, dir: [0, -1, 0] };
    case "-z":
    case "bottom":
      return { point: center, dir: [0, 0, -1] };
    case "z":
    case "+z":
    case "top":
    case "side":
    case "axis":
    default:
      return { point: center, dir: [0, 0, 1] };
  }
}

function getWorldPlane(
  comp: AssemblyComponent,
  bbox: BoundingBox3D,
  feature: string | undefined,
): { point: Vec3; normal: Vec3 } {
  const local = getLocalFacePlane(bbox, feature);
  const rot = eulerToMatrix(comp.rotation);
  const wp = matVec3(rot, local.point);
  const wn = normalize3(matVec3(rot, local.normal));
  return {
    point: [
      wp[0] + comp.position[0],
      wp[1] + comp.position[1],
      wp[2] + comp.position[2],
    ],
    normal: wn,
  };
}

function getWorldAxis(
  comp: AssemblyComponent,
  bbox: BoundingBox3D,
  feature: string | undefined,
): { point: Vec3; dir: Vec3 } {
  const local = getLocalAxisRay(bbox, feature);
  const rot = eulerToMatrix(comp.rotation);
  const wp = matVec3(rot, local.point);
  const wd = normalize3(matVec3(rot, local.dir));
  return {
    point: [
      wp[0] + comp.position[0],
      wp[1] + comp.position[1],
      wp[2] + comp.position[2],
    ],
    dir: wd,
  };
}

function defaultBBox(): BoundingBox3D {
  return { min: [0, 0, 0], max: [0, 0, 0] };
}

function referencesComponent(ref: string, instanceId: string): boolean {
  return ref === instanceId || ref.startsWith(`${instanceId}:`);
}

export class AssemblyManager {
  private readonly assemblies = new Map<string, AssemblyRecord>();

  exportState(): AssemblyState {
    return {
      assemblies: Array.from(this.assemblies.values()).map(clone),
    };
  }

  restoreState(state: AssemblyState): void {
    this.assemblies.clear();
    for (const assembly of state.assemblies) {
      this.assemblies.set(assembly.id, clone(assembly));
    }
  }

  createAssembly(name: string): AssemblyRecord {
    const assembly: AssemblyRecord = {
      id: randomUUID(),
      name,
      components: [],
      mates: [],
      explodedViews: [],
    };
    this.assemblies.set(assembly.id, assembly);
    return clone(assembly);
  }

  listAssemblies(): AssemblyRecord[] {
    return Array.from(this.assemblies.values()).map(clone);
  }

  getAssembly(id: string): AssemblyRecord | undefined {
    const assembly = this.assemblies.get(id);
    return assembly ? clone(assembly) : undefined;
  }

  addComponent(
    assemblyId: string,
    ref: string,
    position: [number, number, number],
    rotation: [number, number, number],
  ): AssemblyComponent {
    const assembly = this.assemblies.get(assemblyId);
    if (!assembly) {
      throw new Error(`Assembly not found: ${assemblyId}`);
    }
    const component: AssemblyComponent = {
      id: randomUUID(),
      ref,
      position: [position[0], position[1], position[2]],
      rotation: [rotation[0], rotation[1], rotation[2]],
    };
    assembly.components.push(component);
    return clone(component);
  }

  removeComponent(assemblyId: string, instanceId: string): boolean {
    const assembly = this.assemblies.get(assemblyId);
    if (!assembly) {
      throw new Error(`Assembly not found: ${assemblyId}`);
    }
    const before = assembly.components.length;
    assembly.components = assembly.components.filter(
      (component) => component.id !== instanceId,
    );
    const removed = before !== assembly.components.length;
    if (removed) {
      // Cascade-delete dangling mates referencing the removed component
      assembly.mates = assembly.mates.filter(
        (mate) =>
          !referencesComponent(mate.a, instanceId) &&
          !referencesComponent(mate.b, instanceId),
      );
      // Cascade-clean dangling component references in exploded views
      for (const view of assembly.explodedViews) {
        view.steps = view.steps
          .map((step) => ({
            ...step,
            componentIds: step.componentIds.filter((cid) => cid !== instanceId),
          }))
          .filter((step) => step.componentIds.length > 0);
      }
    }
    return removed;
  }

  addMate(
    assemblyId: string,
    type: string,
    a: string,
    b: string,
    value?: number,
    resolveBBox?: LocalBBoxResolver,
  ): AssemblyMate {
    const assembly = this.assemblies.get(assemblyId);
    if (!assembly) {
      throw new Error(`Assembly not found: ${assemblyId}`);
    }

    const parsedA = parseMateReference(a);
    const parsedB = parseMateReference(b);

    const compA = assembly.components.find((item) => item.id === parsedA.componentId);
    if (!compA) {
      throw new Error(`Mate component A not found in assembly: ${parsedA.componentId}`);
    }
    const compB = assembly.components.find((item) => item.id === parsedB.componentId);
    if (!compB) {
      throw new Error(`Mate component B not found in assembly: ${parsedB.componentId}`);
    }
    if (compA.id === compB.id) {
      throw new Error(`Cannot mate a component to itself: ${compA.id}`);
    }

    if ((type === "distance" || type === "angle") && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error(`Mate type "${type}" requires a finite numeric value`);
    }

    const mate: AssemblyMate = { id: randomUUID(), type, a, b, value };
    assembly.mates.push(mate);

    // Solve constraint to update driven component B's position / rotation
    this.solveMateConstraint(compA, parsedA.feature, compB, parsedB.feature, type, value, resolveBBox);

    return clone(mate);
  }

  private solveMateConstraint(
    compA: AssemblyComponent,
    featureA: string | undefined,
    compB: AssemblyComponent,
    featureB: string | undefined,
    type: string,
    value: number | undefined,
    resolveBBox?: LocalBBoxResolver,
  ): void {
    const bboxA = resolveBBox?.(compA.ref) ?? defaultBBox();
    const bboxB = resolveBBox?.(compB.ref) ?? defaultBBox();

    if (type === "coincident" || type === "distance") {
      const planeA = getWorldPlane(compA, bboxA, featureA ?? "top");
      let planeB = getWorldPlane(compB, bboxB, featureB ?? "bottom");

      // If mating opposing exterior faces (e.g. top to bottom), target normalB = -normalA.
      // If faces already face opposite (dot < 0), align to -normalA; if same side and no rotation needed when opposite.
      const targetNormalB: Vec3 = [-planeA.normal[0], -planeA.normal[1], -planeA.normal[2]];
      if (dot3(planeB.normal, targetNormalB) < 1 - 1e-6) {
        const deltaRot = rotationBetweenVectors(planeB.normal, targetNormalB);
        const newRotMat = matMul3(deltaRot, eulerToMatrix(compB.rotation));
        compB.rotation = matrixToEuler(newRotMat);
        planeB = getWorldPlane(compB, bboxB, featureB ?? "bottom");
      }

      const targetGap = type === "distance" ? (value ?? 0) : 0;
      // We want dot(planeB.point + shift - planeA.point, planeA.normal) = targetGap
      const currentGap = dot3(
        [
          planeB.point[0] - planeA.point[0],
          planeB.point[1] - planeA.point[1],
          planeB.point[2] - planeA.point[2],
        ],
        planeA.normal,
      );
      const shift = targetGap - currentGap;
      compB.position = [
        snapZero(compB.position[0] + planeA.normal[0] * shift),
        snapZero(compB.position[1] + planeA.normal[1] * shift),
        snapZero(compB.position[2] + planeA.normal[2] * shift),
      ];
      return;
    }

    if (type === "concentric") {
      const axisA = getWorldAxis(compA, bboxA, featureA ?? "z");
      let axisB = getWorldAxis(compB, bboxB, featureB ?? "z");

      // Align axisB direction with axisA direction (keeping nearest orientation)
      const dirDot = dot3(axisB.dir, axisA.dir);
      const targetDir: Vec3 =
        dirDot >= 0 ? axisA.dir : [-axisA.dir[0], -axisA.dir[1], -axisA.dir[2]];
      if (Math.abs(dirDot) < 1 - 1e-6) {
        const deltaRot = rotationBetweenVectors(axisB.dir, targetDir);
        const newRotMat = matMul3(deltaRot, eulerToMatrix(compB.rotation));
        compB.rotation = matrixToEuler(newRotMat);
        axisB = getWorldAxis(compB, bboxB, featureB ?? "z");
      }

      // Translate compB perpendicular to axisA so axisB.point lies on axisA line
      const diff: Vec3 = [
        axisA.point[0] - axisB.point[0],
        axisA.point[1] - axisB.point[1],
        axisA.point[2] - axisB.point[2],
      ];
      const along = dot3(diff, axisA.dir);
      const perpShift: Vec3 = [
        diff[0] - axisA.dir[0] * along,
        diff[1] - axisA.dir[1] * along,
        diff[2] - axisA.dir[2] * along,
      ];
      compB.position = [
        snapZero(compB.position[0] + perpShift[0]),
        snapZero(compB.position[1] + perpShift[1]),
        snapZero(compB.position[2] + perpShift[2]),
      ];
      return;
    }

    if (type === "parallel") {
      const planeA = getWorldPlane(compA, bboxA, featureA ?? "top");
      const planeB = getWorldPlane(compB, bboxB, featureB ?? "top");
      const d = dot3(planeB.normal, planeA.normal);
      const targetNormal: Vec3 =
        d >= 0 ? planeA.normal : [-planeA.normal[0], -planeA.normal[1], -planeA.normal[2]];
      if (Math.abs(d) < 1 - 1e-6) {
        const deltaRot = rotationBetweenVectors(planeB.normal, targetNormal);
        const newRotMat = matMul3(deltaRot, eulerToMatrix(compB.rotation));
        compB.rotation = matrixToEuler(newRotMat);
      }
      return;
    }

    if (type === "angle") {
      const planeA = getWorldPlane(compA, bboxA, featureA ?? "front");
      const planeB = getWorldPlane(compB, bboxB, featureB ?? "front");
      const targetRad = ((value ?? 0) * Math.PI) / 180;

      // Pick a rotation axis perpendicular to planeA.normal
      let rotAxis = cross3(planeA.normal, planeB.normal);
      if (len3(rotAxis) <= 1e-6) {
        rotAxis =
          Math.abs(planeA.normal[2]) < 0.9
            ? [0, 0, 1]
            : [1, 0, 0];
      }
      rotAxis = normalize3(rotAxis);

      // Desired normalB = rotate planeA.normal by targetRad around rotAxis
      const targetRot = axisAngleToMatrix(rotAxis, targetRad);
      const desiredNormalB = normalize3(matVec3(targetRot, planeA.normal));
      const deltaRot = rotationBetweenVectors(planeB.normal, desiredNormalB);
      const newRotMat = matMul3(deltaRot, eulerToMatrix(compB.rotation));
      compB.rotation = matrixToEuler(newRotMat);
    }
  }

  getComponent(
    assemblyId: string,
    instanceId: string,
  ): AssemblyComponent | undefined {
    const assembly = this.assemblies.get(assemblyId);
    const comp = assembly?.components.find((item) => item.id === instanceId);
    return comp ? clone(comp) : undefined;
  }

  setComponentFlexible(
    assemblyId: string,
    instanceId: string,
    flexible: boolean,
  ): AssemblyComponent {
    const assembly = this.assemblies.get(assemblyId);
    if (!assembly) {
      throw new Error(`Assembly not found: ${assemblyId}`);
    }
    const component = assembly.components.find((item) => item.id === instanceId);
    if (!component) {
      throw new Error(`Component not found: ${instanceId}`);
    }
    component.flexible = flexible;
    return clone(component);
  }

  createExplodedView(assemblyId: string, name: string): ExplodedViewRecord {
    const assembly = this.assemblies.get(assemblyId);
    if (!assembly) {
      throw new Error(`Assembly not found: ${assemblyId}`);
    }
    const view: ExplodedViewRecord = { id: randomUUID(), name, steps: [] };
    assembly.explodedViews.push(view);
    return clone(view);
  }

  addExplodeStep(
    assemblyId: string,
    viewId: string,
    componentIds: string[],
    direction: [number, number, number],
    distance: number,
  ): ExplodedViewRecord {
    const assembly = this.assemblies.get(assemblyId);
    if (!assembly) {
      throw new Error(`Assembly not found: ${assemblyId}`);
    }
    const view = assembly.explodedViews.find((item) => item.id === viewId);
    if (!view) {
      throw new Error(`Exploded view not found: ${viewId}`);
    }
    const dirLen = Math.hypot(direction[0], direction[1], direction[2]);
    if (!Number.isFinite(dirLen) || dirLen <= 1e-12) {
      throw new Error("Explode step direction must be a non-zero vector");
    }
    if (!Number.isFinite(distance) || distance <= 0) {
      throw new Error("Explode step distance must be positive");
    }
    const validIds = new Set(assembly.components.map((c) => c.id));
    for (const cid of componentIds) {
      if (!validIds.has(cid)) {
        throw new Error(`Explode step references unknown component: ${cid}`);
      }
    }
    const normalizedDir: [number, number, number] = [
      snapZero(direction[0] / dirLen),
      snapZero(direction[1] / dirLen),
      snapZero(direction[2] / dirLen),
    ];
    view.steps.push({
      componentIds: [...componentIds],
      direction: normalizedDir,
      distance,
    });
    return clone(view);
  }
}
