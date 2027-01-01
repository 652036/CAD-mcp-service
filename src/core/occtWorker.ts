import { parentPort, workerData } from "node:worker_threads";
import type { Entity3D } from "./types.js";
import {
  getCachedCompiledOcctWasmModule,
  isOcctWasmFatalError,
  OpenCascadeAdapter,
  setCachedCompiledOcctWasmModule,
  type OpenCascadeStatus,
} from "./OpenCascadeAdapter.js";
import {
  assertOcctDone,
  buildPathWireOcct,
  buildProfileWireOcct,
  buildStandalonePrimitiveShapeOcct,
  computeEntityShapeFingerprint,
  computeOcctMetricsForShape,
  deserializeOcctShapeFromBrep,
  extractShapeTopologyOcct,
  getProfileZ,
  getStoredBrep,
  makeOcctPrism,
  makeOcctRevol,
  makeTransformOcct,
  resolveTargetFacesOcct,
  serializeOcctShapeToBrep,
  snap,
} from "./GeometryEngine.js";
import { occtReadExchangeWithShapes, occtWriteExchangeWithShapes } from "../parsers/StepParser.js";
import { getBoundingBox3D } from "../utils/solidMetrics.js";
import type {
  OcctEntitySnapshot,
  OcctExportEntitySnapshot,
  OcctWorkerMethod,
  OcctWorkerRequestMap,
  OcctWorkerRequestMessage,
  OcctWorkerResponseMessage,
} from "./OcctWorkerHost.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctAny = Record<string, any>;

const adapter = new OpenCascadeAdapter();
const workerShapeCache = new Map<string, { shape: unknown; brep?: string; fingerprint?: string }>();
let reportedCompiledWasmModule = false;

const initialWasmModule = (workerData as { wasmModule?: unknown } | null)?.wasmModule;
if (initialWasmModule instanceof WebAssembly.Module) {
  setCachedCompiledOcctWasmModule(initialWasmModule);
  reportedCompiledWasmModule = true;
}

function maybeReportCompiledWasmModule(): void {
  if (reportedCompiledWasmModule || !parentPort) return;
  const compiled = getCachedCompiledOcctWasmModule();
  if (compiled instanceof WebAssembly.Module) {
    reportedCompiledWasmModule = true;
    parentPort.postMessage({ type: "wasmModule", module: compiled } satisfies OcctWorkerResponseMessage);
  }
}

async function getOcctStatus(): Promise<OpenCascadeStatus> {
  const status = await adapter.getStatus();
  maybeReportCompiledWasmModule();
  return status;
}

async function ensureOcct(): Promise<OcctAny | null> {
  const existing = adapter.getLoadedModule();
  if (existing) return existing as OcctAny;
  const status = await adapter.getStatus();
  maybeReportCompiledWasmModule();
  return status.available ? (adapter.getLoadedModule() as OcctAny | null) : null;
}

function getCachedWorkerShape(snapshot: OcctEntitySnapshot): unknown | undefined {
  const entry = workerShapeCache.get(snapshot.entity.id);
  if (!entry) return undefined;
  const brep = getStoredBrep(snapshot.entity);
  if (entry.brep !== brep) {
    workerShapeCache.delete(snapshot.entity.id);
    return undefined;
  }
  if (entry.fingerprint === undefined) {
    entry.fingerprint = snapshot.fingerprint;
    return entry.shape;
  }
  if (entry.fingerprint !== snapshot.fingerprint) {
    workerShapeCache.delete(snapshot.entity.id);
    return undefined;
  }
  return entry.shape;
}

function cacheWorkerShape(entityId: string, shape: unknown, brep?: string, fingerprint?: string): void {
  workerShapeCache.set(entityId, { shape, brep, fingerprint });
}

function buildShapeFromSnapshot(oc: OcctAny, snapshot: OcctEntitySnapshot): unknown | undefined {
  const entity = snapshot.entity;
  const brep = getStoredBrep(entity);
  if (entity.type === "boolean_result") {
    return getCachedWorkerShape(snapshot) ?? (brep ? deserializeOcctShapeFromBrep(oc, brep) : undefined);
  }
  if ((entity.type === "prism" || entity.type === "revolution") && brep) {
    const restored = deserializeOcctShapeFromBrep(oc, brep);
    if (restored) return restored;
  }
  if (entity.type === "prism") {
    const height = entity.coords?.[4] ?? 0;
    if (snapshot.profile && height > 0) {
      return makeOcctPrism(oc, snapshot.profile, height);
    }
    return buildStandalonePrimitiveShapeOcct(oc, entity);
  }
  if (entity.type === "revolution") {
    const ax = entity.properties?.axis as { x1?: number; y1?: number; x2?: number; y2?: number } | undefined;
    const ang = typeof entity.properties?.angle === "number" ? entity.properties.angle : entity.coords?.[4];
    if (
      snapshot.profile &&
      ax &&
      [ax.x1, ax.y1, ax.x2, ax.y2].every((v) => typeof v === "number") &&
      typeof ang === "number" &&
      ang > 0
    ) {
      const len = Math.hypot(ax.x2! - ax.x1!, ax.y2! - ax.y1!);
      if (len > 1e-9) {
        return makeOcctRevol(
          oc,
          snapshot.profile,
          ax.x1!,
          ax.y1!,
          (ax.x2! - ax.x1!) / len,
          (ax.y2! - ax.y1!) / len,
          Math.min(Math.PI * 2, ang),
        );
      }
    }
    return undefined;
  }
  return buildStandalonePrimitiveShapeOcct(oc, entity);
}

function getOrBuildWorkerShape(oc: OcctAny, snapshot: OcctEntitySnapshot): unknown | undefined {
  const cached = getCachedWorkerShape(snapshot);
  if (cached) return cached;
  const built = buildShapeFromSnapshot(oc, snapshot);
  if (built) {
    cacheWorkerShape(snapshot.entity.id, built, getStoredBrep(snapshot.entity), snapshot.fingerprint);
  }
  return built;
}

function resolveExportShape(oc: OcctAny, item: OcctExportEntitySnapshot): unknown | null {
  try {
    if (item.entity.id && item.fingerprint) {
      const as3d = item.entity as Entity3D;
      const s = getOrBuildWorkerShape(oc, {
        entity: as3d,
        profile: item.profile,
        fingerprint: item.fingerprint,
      });
      if (s) return s;
    }
    const brep = item.entity.properties?.occtBrep;
    if (typeof brep === "string" && brep.trim()) {
      const restored = deserializeOcctShapeFromBrep(oc, brep);
      if (restored) return restored;
    }
    return buildStandalonePrimitiveShapeOcct(oc, item.entity) ?? null;
  } catch {
    return null;
  }
}

function finalizeFeatureShape(
  oc: OcctAny,
  shape: unknown,
  operation: string,
  resultEntityId: string,
  opts?: { requireSolid?: boolean; emptyError?: string },
) {
  const emptyErr = opts?.emptyError ?? `Feature operation "${operation}" produced an empty or invalid solid`;
  if (
    opts?.requireSolid &&
    !new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE).More()
  ) {
    throw new Error(emptyErr);
  }
  const occtBrep = serializeOcctShapeToBrep(oc, shape);
  const metrics = computeOcctMetricsForShape(oc, shape, "boolean_result", true);
  if (!metrics.volume || metrics.volume <= 1e-6 || !metrics.bbox) {
    throw new Error(emptyErr);
  }
  cacheWorkerShape(resultEntityId, shape, occtBrep, undefined);
  return { occtBrep, metrics };
}

async function handleRequest<M extends OcctWorkerMethod>(
  method: M,
  params: OcctWorkerRequestMap[M]["params"],
): Promise<unknown> {
  switch (method) {
    case "getStatus":
      return getOcctStatus();

    case "invalidateShape": {
      const p = params as OcctWorkerRequestMap["invalidateShape"]["params"];
      workerShapeCache.delete(p.entityId);
      return true;
    }

    case "clearShapeCache": {
      workerShapeCache.clear();
      return true;
    }

    case "simulateFault": {
      const p = params as OcctWorkerRequestMap["simulateFault"]["params"];
      if (p.kind === "fatal") {
        throw new WebAssembly.RuntimeError(p.message ?? "memory access out of bounds");
      }
      await new Promise((resolve) => setTimeout(resolve, p.delayMs ?? 60_000));
      return true;
    }

    case "createSolid": {
      const p = params as OcctWorkerRequestMap["createSolid"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false, cached: false };
      if (p.snapshot.entity.properties?.occtMetrics) {
        return { available: true, cached: false };
      }
      try {
        const builtShape = buildShapeFromSnapshot(oc, p.snapshot);
        if (!builtShape) return { available: true, cached: false };
        const metrics = computeOcctMetricsForShape(oc, builtShape, p.snapshot.entity.type, true);
        const finalEntity: Entity3D = {
          ...p.snapshot.entity,
          id: p.resultEntityId,
          properties: { ...(p.snapshot.entity.properties ?? {}), occtMetrics: metrics },
        };
        const fp = computeEntityShapeFingerprint(finalEntity, p.snapshot.profile);
        cacheWorkerShape(p.resultEntityId, builtShape, getStoredBrep(finalEntity), fp);
        return { available: true, metrics, cached: true };
      } catch {
        return { available: true, cached: false };
      }
    }

    case "createPrism": {
      const p = params as OcctWorkerRequestMap["createPrism"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false };
      const shape = makeOcctPrism(oc, p.profile, p.heightMm);
      const occtBrep = serializeOcctShapeToBrep(oc, shape);
      const metrics = computeOcctMetricsForShape(oc, shape, "prism", true);
      cacheWorkerShape(p.resultEntityId, shape, occtBrep, undefined);
      return { available: true, occtBrep, metrics };
    }

    case "createRevolution": {
      const p = params as OcctWorkerRequestMap["createRevolution"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false };
      try {
        const shape = makeOcctRevol(oc, p.profile, p.x1, p.y1, p.ux, p.uy, p.angle);
        const occtBrep = serializeOcctShapeToBrep(oc, shape);
        const computed = computeOcctMetricsForShape(oc, shape, "revolution", true);
        const metrics = (computed.volume ?? 0) > 1e-9 ? computed : undefined;
        cacheWorkerShape(p.resultEntityId, shape, occtBrep, undefined);
        return { available: true, occtBrep, metrics };
      } catch {
        return { available: true };
      }
    }

    case "booleanOp": {
      const p = params as OcctWorkerRequestMap["booleanOp"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false };
      const shapeA = getOrBuildWorkerShape(oc, p.entityA);
      let shapeB = getOrBuildWorkerShape(oc, p.entityB);
      if (!shapeA || !shapeB) {
        const missing = !shapeA ? p.entityA.entity : p.entityB.entity;
        throw new Error(
          `Cannot perform exact boolean "${p.operation}": operand "${missing.id}" (${missing.type}) has no exact OCCT B-Rep geometry (cached shape or serialized occtBrep). Refusing to approximate with a bounding box.`,
        );
      }
      if (p.perturbScale !== undefined && p.perturbScale !== 1) {
        const b = getBoundingBox3D(p.entityB.entity);
        const tr = new oc.gp_Trsf_1();
        tr.SetScale(
          new oc.gp_Pnt_3((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2),
          p.perturbScale,
        );
        shapeB = new oc.BRepBuilderAPI_Transform_2(shapeB, tr, true).Shape();
      }
      const op =
        p.operation === "union"
          ? new oc.BRepAlgoAPI_Fuse_3(shapeA, shapeB)
          : p.operation === "subtract"
            ? new oc.BRepAlgoAPI_Cut_3(shapeA, shapeB)
            : new oc.BRepAlgoAPI_Common_3(shapeA, shapeB);
      assertOcctDone(op, `OCCT boolean ${p.operation} failed`);
      const finalized = finalizeFeatureShape(oc, op.Shape(), p.operation, p.resultEntityId, {
        requireSolid: true,
        emptyError: "Boolean operation result is empty",
      });
      return { available: true, ...finalized };
    }

    case "edgeModifier": {
      const p = params as OcctWorkerRequestMap["edgeModifier"]["params"];
      const oc = await ensureOcct();
      if (!oc) throw new Error(`OCCT backend is unavailable for ${p.kind}`);
      const shape = getOrBuildWorkerShape(oc, p.solid);
      if (!shape) throw new Error(`Unable to construct B-Rep shape for solid: ${p.solid.entity.id}`);
      const param = p.kind === "fillet_3d" ? "radius" : "distance";
      const verb = p.kind === "fillet_3d" ? "fillet" : "chamfer";
      const selectable = extractShapeTopologyOcct(oc, shape, p.solid.entity.type).rawEdges.filter(
        (e) => !e.degenerated && e.length > 1e-6,
      );
      if (!selectable.length || p.solid.entity.type === "sphere" || p.solid.entity.type === "torus") {
        throw new Error(
          `Cannot ${verb} solid "${p.solid.entity.id}" (${p.solid.entity.type}): solid has no sharp edges to ${verb}`,
        );
      }
      const targets = p.edgeIds?.length
        ? p.edgeIds.map((eid) => {
            const f = selectable.find((e) => e.id === eid);
            if (!f) throw new Error(`Edge not found on solid "${p.solid.entity.id}": ${eid}`);
            return f;
          })
        : selectable;
      const op =
        p.kind === "fillet_3d"
          ? new oc.BRepFilletAPI_MakeFillet(shape, oc.ChFi3d_FilletShape.ChFi3d_Rational)
          : new oc.BRepFilletAPI_MakeChamfer(shape);
      for (const edge of targets) op.Add_2(p.size, edge.edge);
      op.Build();
      assertOcctDone(op, `${p.kind} failed (${param} ${p.size} may be too large or edges are smooth)`);
      const finalized = finalizeFeatureShape(oc, op.Shape(), p.kind, p.resultEntityId);
      return { ...finalized, edgeIds: targets.map((e) => e.id) };
    }

    case "shell": {
      const p = params as OcctWorkerRequestMap["shell"]["params"];
      const oc = await ensureOcct();
      if (!oc) throw new Error("OCCT backend is unavailable for shell");
      const shape = getOrBuildWorkerShape(oc, p.solid);
      if (!shape) throw new Error(`Unable to construct B-Rep shape for solid: ${p.solid.entity.id}`);
      const matched = resolveTargetFacesOcct(
        extractShapeTopologyOcct(oc, shape, p.solid.entity.type).rawFaces,
        p.openFaces,
      );
      const mode = oc.BRepOffset_Mode.BRepOffset_Skin;
      const join = oc.GeomAbs_JoinType.GeomAbs_Arc;
      let resultShape: unknown;
      if (matched.length > 0) {
        const list = new oc.TopTools_ListOfShape_1();
        for (const f of matched) list.Append_1(f.face);
        const thick = new oc.BRepOffsetAPI_MakeThickSolid_1();
        thick.MakeThickSolidByJoin(shape, list, -p.thickness, 1e-3, mode, false, false, join, false);
        assertOcctDone(thick, `shell operation failed for thickness ${p.thickness}`);
        resultShape = thick.Shape();
      } else {
        const offsetOp = new oc.BRepOffsetAPI_MakeOffsetShape_1();
        offsetOp.PerformByJoin(shape, -p.thickness, 1e-3, mode, false, false, join, false);
        resultShape = new oc.BRepAlgoAPI_Cut_3(shape, offsetOp.Shape()).Shape();
      }
      const finalized = finalizeFeatureShape(oc, resultShape, "shell", p.resultEntityId);
      return { ...finalized, openFaces: matched.map((f) => f.id) };
    }

    case "draftAngle": {
      const p = params as OcctWorkerRequestMap["draftAngle"]["params"];
      const oc = await ensureOcct();
      if (!oc) throw new Error("OCCT backend is unavailable for draft_angle");
      const shape = getOrBuildWorkerShape(oc, p.solid);
      if (!shape) throw new Error(`Unable to construct B-Rep shape for solid: ${p.solid.entity.id}`);
      const { rawFaces } = extractShapeTopologyOcct(oc, shape, p.solid.entity.type);
      const targets = p.faceIds?.length
        ? resolveTargetFacesOcct(rawFaces, p.faceIds)
        : rawFaces.filter(
            (f) => Math.abs(f.normal[0] * p.dirVec[0] + f.normal[1] * p.dirVec[1] + f.normal[2] * p.dirVec[2]) < 0.5,
          );
      if (!targets.length) throw new Error("draft_angle found no valid side faces perpendicular to pull direction");
      const ocDir = new oc.gp_Dir_4(...p.dirVec);
      const neutralPlane = new oc.gp_Pln_3(new oc.gp_Pnt_3(...p.neutralPt), ocDir);
      const draft = new oc.BRepOffsetAPI_DraftAngle_2(shape);
      for (const f of targets) draft.Add(f.face, ocDir, (p.angleDegrees * Math.PI) / 180, neutralPlane, true);
      draft.Build();
      assertOcctDone(draft, `draft_angle failed for angle ${p.angleDegrees} deg`);
      const finalized = finalizeFeatureShape(oc, draft.Shape(), "draft_angle", p.resultEntityId);
      return { ...finalized, faceIds: targets.map((f) => f.id) };
    }

    case "loft": {
      const p = params as OcctWorkerRequestMap["loft"]["params"];
      const oc = await ensureOcct();
      if (!oc) throw new Error("OCCT backend is unavailable for loft");
      const rawZs = p.profiles.map(getProfileZ);
      const allSameZ = rawZs.every((z) => Math.abs(z - rawZs[0]) <= 1e-9);
      const spacing = 10;
      const loft = new oc.BRepOffsetAPI_ThruSections(true, false, 1e-6);
      p.profiles.forEach((prof, i) =>
        loft.AddWire(buildProfileWireOcct(oc, prof, allSameZ ? rawZs[0] + i * spacing : rawZs[i])),
      );
      loft.Build();
      assertOcctDone(loft, "OCCT loft (ThruSections) failed to build solid");
      const finalized = finalizeFeatureShape(oc, loft.Shape(), "loft", p.resultEntityId);
      return { ...finalized, ...(allSameZ ? { autoZSpacing: spacing } : {}) };
    }

    case "sweep": {
      const p = params as OcctWorkerRequestMap["sweep"]["params"];
      const oc = await ensureOcct();
      if (!oc) throw new Error("OCCT backend is unavailable for sweep");
      const { wire: pathWire, startPoint, startTangent } = buildPathWireOcct(oc, p.pathEntity);
      const face = new oc.BRepBuilderAPI_MakeFace_15(
        buildProfileWireOcct(oc, p.profile, { origin: startPoint, normal: startTangent }),
        true,
      ).Face();
      const pipe = new oc.BRepOffsetAPI_MakePipe_1(pathWire, face);
      pipe.Build();
      assertOcctDone(pipe, "OCCT sweep (MakePipe) failed to build solid");
      return finalizeFeatureShape(oc, pipe.Shape(), "sweep", p.resultEntityId);
    }

    case "getTopology": {
      const p = params as OcctWorkerRequestMap["getTopology"]["params"];
      const oc = await ensureOcct();
      if (!oc) return null;
      const shape = getOrBuildWorkerShape(oc, p.solid);
      if (!shape) return null;
      const { topology } = extractShapeTopologyOcct(oc, shape, p.solid.entity.type);
      return topology.faces.length ? topology : null;
    }

    case "measureMinimumDistance": {
      const p = params as OcctWorkerRequestMap["measureMinimumDistance"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false, distance: null, cachedA: false, cachedB: false };
      let shapeA = getOrBuildWorkerShape(oc, p.entityA);
      let shapeB = getOrBuildWorkerShape(oc, p.entityB);
      const cachedA = Boolean(shapeA);
      const cachedB = Boolean(shapeB);
      if (!shapeA || !shapeB) {
        const missing = !shapeA ? p.entityA.entity : p.entityB.entity;
        if (missing.type === "boolean_result") {
          throw new Error(
            `Cannot compute exact minimum distance: operand "${missing.id}" (boolean_result) has no exact OCCT B-Rep geometry (cached shape or serialized occtBrep). Refusing to approximate with a bounding box.`,
          );
        }
        return { available: true, distance: null, cachedA, cachedB };
      }
      if (p.transformA) shapeA = new oc.BRepBuilderAPI_Transform_2(shapeA, makeTransformOcct(oc, p.transformA), true).Shape();
      if (p.transformB) shapeB = new oc.BRepBuilderAPI_Transform_2(shapeB, makeTransformOcct(oc, p.transformB), true).Shape();
      const calc = new oc.BRepExtrema_DistShapeShape_2(
        shapeA,
        shapeB,
        oc.Extrema_ExtFlag.Extrema_ExtFlag_MINMAX,
        oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad,
      );
      return {
        available: true,
        distance: calc.IsDone() ? Math.max(0, snap(calc.Value())) : null,
        cachedA,
        cachedB,
      };
    }

    case "exportExchange": {
      const p = params as OcctWorkerRequestMap["exportExchange"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false, content: null };
      const content = occtWriteExchangeWithShapes(p.format, oc, p.solids, (item) => resolveExportShape(oc, item));
      return { available: true, content };
    }

    case "importExchange": {
      const p = params as OcctWorkerRequestMap["importExchange"]["params"];
      const oc = await ensureOcct();
      if (!oc) return { available: false, solids: null };
      const solids = occtReadExchangeWithShapes(p.format, oc, p.content);
      return { available: true, solids };
    }

    default:
      throw new Error(`Unknown OCCT worker method: ${String(method)}`);
  }
}

if (parentPort) {
  // Guarantee zero extraneous stdout/stderr logs from the worker thread so
  // parent stdio JSON-RPC 2.0 traffic stays completely clean.
  const noopWrite = (() => true) as typeof process.stdout.write;
  process.stdout.write = noopWrite;
  process.stderr.write = noopWrite;

  const port = parentPort;
  port.on("message", (msg: OcctWorkerRequestMessage) => {
    void (async () => {
      try {
        const result = await handleRequest(msg.method, msg.params);
        const response: OcctWorkerResponseMessage = { id: msg.id, ok: true, result };
        port.postMessage(response);
      } catch (err) {
        const fatal = isOcctWasmFatalError(err);
        if (fatal) {
          workerShapeCache.clear();
          adapter.reset();
        }
        const response: OcctWorkerResponseMessage = {
          id: msg.id,
          ok: false,
          error: {
            message: err instanceof Error ? err.message : String(err),
            name: err instanceof Error ? err.name : undefined,
            fatal,
          },
        };
        port.postMessage(response);
      }
    })();
  });
}
