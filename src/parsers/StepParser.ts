import type { Entity, Entity3D, NewEntity3D } from "../core/types.js";
import {
  getLoadedOcctModuleSync,
  getSharedOpenCascadeAdapter,
} from "../core/OpenCascadeAdapter.js";
import {
  computeOcctMetricsForShape,
  deserializeOcctShapeFromBrep,
  makeShortOcctFilename,
  serializeOcctShapeToBrep,
  type GeometryEngine,
} from "../core/GeometryEngine.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { getStoredOcctMetrics } from "../utils/solidMetrics.js";
import { tessellateEntity3D, type CadEntityLike } from "./StlParser.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctAny = Record<string, any>;

function snapZero(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.abs(n) < 1e-11 ? 0 : n;
}

function fmtStepNum(n: number): string {
  const v = snapZero(n);
  if (Number.isInteger(v)) return `${v}.`;
  return Number(v.toFixed(6)).toString();
}

type SerializedSolidRecord = {
  type: Entity3D["type"];
  coords: number[];
  layer?: string;
  volume?: number;
  surfaceArea?: number;
  centroid?: [number, number, number];
  bbox?: { min: [number, number, number]; max: [number, number, number] };
  mesh?: { positions: number[]; indices: number[] };
  operation?: string;
  occtBrep?: string;
  profileType?: string;
  profileArea?: number;
  profilePerimeter?: number;
  axis?: { x1: number; y1: number; x2: number; y2: number };
  angle?: number;
  centroidRadius?: number;
};

function serializeEntityRecord(entity: CadEntityLike): SerializedSolidRecord {
  const metrics = getStoredOcctMetrics(entity as Entity);
  const rec: SerializedSolidRecord = {
    type: entity.type as Entity3D["type"],
    coords: [...entity.coords],
  };
  if (entity.layer) rec.layer = entity.layer;
  if (typeof entity.properties?.operation === "string") {
    rec.operation = entity.properties.operation;
  }
  if (typeof entity.properties?.occtBrep === "string" && entity.properties.occtBrep.length > 0) {
    rec.occtBrep = entity.properties.occtBrep;
  }
  if (typeof entity.properties?.profileType === "string") {
    rec.profileType = entity.properties.profileType;
  }
  if (typeof entity.properties?.profileArea === "number" && Number.isFinite(entity.properties.profileArea)) {
    rec.profileArea = entity.properties.profileArea;
  }
  if (typeof entity.properties?.profilePerimeter === "number" && Number.isFinite(entity.properties.profilePerimeter)) {
    rec.profilePerimeter = entity.properties.profilePerimeter;
  }
  if (entity.properties?.axis && typeof entity.properties.axis === "object") {
    rec.axis = entity.properties.axis as { x1: number; y1: number; x2: number; y2: number };
  }
  if (typeof entity.properties?.angle === "number" && Number.isFinite(entity.properties.angle)) {
    rec.angle = entity.properties.angle;
  }
  if (typeof entity.properties?.centroidRadius === "number" && Number.isFinite(entity.properties.centroidRadius)) {
    rec.centroidRadius = entity.properties.centroidRadius;
  }
  if (metrics) {
    if (typeof metrics.volume === "number" && Number.isFinite(metrics.volume)) {
      rec.volume = metrics.volume;
    }
    if (typeof metrics.surfaceArea === "number" && Number.isFinite(metrics.surfaceArea)) {
      rec.surfaceArea = metrics.surfaceArea;
    }
    if (metrics.centroid) rec.centroid = metrics.centroid;
    if (metrics.bbox) rec.bbox = metrics.bbox;
    if (metrics.mesh && metrics.mesh.positions.length <= 24000) {
      rec.mesh = {
        positions: metrics.mesh.positions,
        indices: metrics.mesh.indices,
      };
    }
  }
  return rec;
}

function deserializeEntityRecord(rec: SerializedSolidRecord, source = "step-import"): NewEntity3D {
  const hasMetrics =
    rec.volume !== undefined ||
    rec.surfaceArea !== undefined ||
    rec.centroid !== undefined ||
    rec.bbox !== undefined ||
    rec.mesh !== undefined;

  return {
    type: rec.type,
    coords: rec.coords.map((v) => snapZero(Number(v))),
    ...(rec.layer ? { layer: rec.layer } : {}),
    properties: {
      source,
      ...(rec.operation ? { operation: rec.operation } : {}),
      ...(rec.occtBrep ? { occtBrep: rec.occtBrep } : {}),
      ...(rec.profileType ? { profileType: rec.profileType } : {}),
      ...(rec.profileArea !== undefined ? { profileArea: rec.profileArea } : {}),
      ...(rec.profilePerimeter !== undefined ? { profilePerimeter: rec.profilePerimeter } : {}),
      ...(rec.axis ? { axis: rec.axis } : {}),
      ...(rec.angle !== undefined ? { angle: rec.angle } : {}),
      ...(rec.centroidRadius !== undefined ? { centroidRadius: rec.centroidRadius } : {}),
      ...(hasMetrics
        ? {
            occtMetrics: {
              ...(rec.volume !== undefined ? { volume: rec.volume } : {}),
              ...(rec.surfaceArea !== undefined ? { surfaceArea: rec.surfaceArea } : {}),
              ...(rec.centroid ? { centroid: rec.centroid } : {}),
              ...(rec.bbox ? { bbox: rec.bbox } : {}),
              ...(rec.mesh ? { mesh: rec.mesh } : {}),
            },
          }
        : {}),
    },
  };
}

function resolveOcctModuleSync(geometryEngine?: GeometryEngine): OcctAny | null {
  const fromEngine = geometryEngine?.getLoadedOcctModule();
  if (fromEngine) return fromEngine as OcctAny;
  return getLoadedOcctModuleSync() as OcctAny | null;
}

async function resolveOcctModuleAsync(geometryEngine?: GeometryEngine): Promise<OcctAny | null> {
  if (geometryEngine) {
    const oc = await geometryEngine.ensureOcctModule();
    if (oc) return oc as OcctAny;
  }
  const adapter = getSharedOpenCascadeAdapter();
  const status = await adapter.getStatus();
  return status.available ? (adapter.getLoadedModule() as OcctAny | null) : null;
}

function buildOcctShapeForExport(
  oc: OcctAny,
  entity: CadEntityLike,
  geometryEngine?: GeometryEngine,
): unknown | null {
  try {
    // 1. Prefer exact cached / reconstructed B-Rep from GeometryEngine (handles prism, revolution, boolean_result, features)
    if (geometryEngine && entity.id && is3dEntity(entity as Entity)) {
      const engineShape = geometryEngine.getOrBuildShapeSync(oc, entity as Entity3D);
      if (engineShape) return engineShape;
    }

    // 2. Restore exact persisted B-Rep if present on entity properties (works even without GeometryEngine instance)
    if (
      typeof entity.properties?.occtBrep === "string" &&
      entity.properties.occtBrep.trim().length > 0
    ) {
      const restored = deserializeOcctShapeFromBrep(oc, entity.properties.occtBrep);
      if (restored) return restored;
    }

    const c = entity.coords ?? [];
    switch (entity.type) {
      case "box": {
        const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
        if (w <= 0 || h <= 0 || d <= 0) return null;
        return new oc.BRepPrimAPI_MakeBox_3(
          new oc.gp_Pnt_3(x, y, z),
          new oc.gp_Pnt_3(x + w, y + h, z + d),
        ).Shape();
      }
      case "sphere": {
        const [cx = 0, cy = 0, cz = 0, r = 0] = c;
        if (r <= 0) return null;
        return new oc.BRepPrimAPI_MakeSphere_5(
          new oc.gp_Pnt_3(cx, cy, cz),
          r,
        ).Shape();
      }
      case "cylinder": {
        const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
        if (r <= 0 || h <= 0) return null;
        const ax2 = new oc.gp_Ax2_3(
          new oc.gp_Pnt_3(cx, cy, cz),
          new oc.gp_Dir_4(0, 0, 1),
        );
        return new oc.BRepPrimAPI_MakeCylinder_3(ax2, r, h).Shape();
      }
      case "cone": {
        const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
        if (h <= 0 || (br <= 0 && tr <= 0)) return null;
        const ax2 = new oc.gp_Ax2_3(
          new oc.gp_Pnt_3(cx, cy, cz),
          new oc.gp_Dir_4(0, 0, 1),
        );
        return new oc.BRepPrimAPI_MakeCone_3(ax2, br, tr, h).Shape();
      }
      case "torus": {
        const [cx = 0, cy = 0, cz = 0, R = 0, r = 0] = c;
        if (R <= 0 || r <= 0 || r >= R) return null;
        const ax2 = new oc.gp_Ax2_3(
          new oc.gp_Pnt_3(cx, cy, cz),
          new oc.gp_Dir_4(0, 0, 1),
        );
        return new oc.BRepPrimAPI_MakeTorus_5(ax2, R, r).Shape();
      }
      case "prism": {
        // Only construct a box when the prism is genuinely rectangular with no non-rect profile;
        // never silently degrade circular/polygonal/elliptical prisms to MakeBox_3.
        const profileType = entity.properties?.profileType;
        if (typeof profileType === "string" && profileType !== "rectangle") {
          return null;
        }
        if (typeof entity.properties?.profileId === "string" && !profileType) {
          return null;
        }
        const [x = 0, y = 0, w = 0, h = 0, d = 0] = c;
        if (w <= 0 || h <= 0 || d <= 0) return null;
        return new oc.BRepPrimAPI_MakeBox_3(
          new oc.gp_Pnt_3(x, y, 0),
          new oc.gp_Pnt_3(x + w, y + h, d),
        ).Shape();
      }
      case "revolution":
      case "boolean_result":
        // Must come from GeometryEngine cache/profile or serialized occtBrep; never substitute a box/cylinder.
        return null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function tryExportStepWithOcct(
  oc: OcctAny,
  solids: CadEntityLike[],
  geometryEngine?: GeometryEngine,
): string | null {
  if (solids.length === 0) return null;
  const shapes: unknown[] = [];
  for (const solid of solids) {
    const shape = buildOcctShapeForExport(oc, solid, geometryEngine);
    if (!shape) {
      // Do not silently drop any solid or degrade it to a box; fall back to full-fidelity STEP writer
      return null;
    }
    shapes.push(shape);
  }

  const filename = makeShortOcctFilename("s", "stp");
  try {
    const writer = new oc.STEPControl_Writer_1();
    for (const shape of shapes) {
      writer.Transfer(
        shape,
        oc.STEPControl_StepModelType.STEPControl_AsIs,
        true,
      );
    }
    const status = writer.Write(filename);
    const doneVal = oc.IFSelect_ReturnStatus?.IFSelect_RetDone?.value;
    const ok =
      status === oc.IFSelect_ReturnStatus?.IFSelect_RetDone ||
      (doneVal !== undefined && status?.value === doneVal);
    if (!ok) return null;
    const rawText = oc.FS.readFile(`/${filename}`, { encoding: "utf8" }) as string;
    return typeof rawText === "string" && rawText.includes("ISO-10303-21") ? rawText : null;
  } catch {
    return null;
  } finally {
    try {
      oc.FS.unlink(`/${filename}`);
    } catch {
      // ignore cleanup error
    }
  }
}

function generatePureIsoStepContent(solids: CadEntityLike[]): string {
  const timestamp = new Date().toISOString().replace(/\.\d+Z$/, "");
  let nextId = 1;
  const alloc = () => `#${nextId++}`;
  const dataLines: string[] = [];

  const appCtx = alloc();
  dataLines.push(`${appCtx}=APPLICATION_CONTEXT('automotive design');`);
  const appProto = alloc();
  dataLines.push(
    `${appProto}=APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${appCtx});`,
  );
  const prodCtx = alloc();
  dataLines.push(`${prodCtx}=PRODUCT_CONTEXT('',${appCtx},'mechanical');`);
  const prod = alloc();
  dataLines.push(`${prod}=PRODUCT('CAD_MCP_MODEL','CAD_MCP_MODEL','',(${prodCtx}));`);
  const pdf = alloc();
  dataLines.push(`${pdf}=PRODUCT_DEFINITION_FORMATION('','',${prod});`);
  const pdCtx = alloc();
  dataLines.push(
    `${pdCtx}=PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design');`,
  );
  const pd = alloc();
  dataLines.push(`${pd}=PRODUCT_DEFINITION('design','',${pdf},${pdCtx});`);
  const pds = alloc();
  dataLines.push(`${pds}=PRODUCT_DEFINITION_SHAPE('','',${pd});`);

  const lenUnit = alloc();
  dataLines.push(`${lenUnit}=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));`);
  const angUnit = alloc();
  dataLines.push(`${angUnit}=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));`);
  const solidAngUnit = alloc();
  dataLines.push(`${solidAngUnit}=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());`);
  const unc = alloc();
  dataLines.push(
    `${unc}=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06),${lenUnit},'distance_accuracy_value','confusion accuracy');`,
  );
  const geomCtx = alloc();
  dataLines.push(
    `${geomCtx}=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenUnit},${angUnit},${solidAngUnit}))REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY'));`,
  );

  const originPt = alloc();
  dataLines.push(`${originPt}=CARTESIAN_POINT('',(0.,0.,0.));`);
  const zDir = alloc();
  dataLines.push(`${zDir}=DIRECTION('',(0.,0.,1.));`);
  const xDir = alloc();
  dataLines.push(`${xDir}=DIRECTION('',(1.,0.,0.));`);
  const worldAx = alloc();
  dataLines.push(`${worldAx}=AXIS2_PLACEMENT_3D('',${originPt},${zDir},${xDir});`);

  const repItems: string[] = [worldAx];

  solids.forEach((solid, idx) => {
    const label = `${solid.type}_${idx + 1}`;
    const c = solid.coords ?? [];

    if (solid.type === "box") {
      const [x = 0, y = 0, z = 0, w = 0, h = 0, d = 0] = c;
      const p = alloc();
      dataLines.push(`${p}=CARTESIAN_POINT('',(${fmtStepNum(x)},${fmtStepNum(y)},${fmtStepNum(z)}));`);
      const ax = alloc();
      dataLines.push(`${ax}=AXIS2_PLACEMENT_3D('',${p},${zDir},${xDir});`);
      const blk = alloc();
      dataLines.push(
        `${blk}=BLOCK('${label}',${ax},${fmtStepNum(w)},${fmtStepNum(h)},${fmtStepNum(d)});`,
      );
      repItems.push(blk);
    } else if (solid.type === "sphere") {
      const [cx = 0, cy = 0, cz = 0, r = 0] = c;
      const p = alloc();
      dataLines.push(`${p}=CARTESIAN_POINT('',(${fmtStepNum(cx)},${fmtStepNum(cy)},${fmtStepNum(cz)}));`);
      const sph = alloc();
      dataLines.push(`${sph}=SPHERE('${label}',${fmtStepNum(r)},${p});`);
      repItems.push(sph);
    } else if (solid.type === "cylinder") {
      const [cx = 0, cy = 0, cz = 0, r = 0, h = 0] = c;
      const p = alloc();
      dataLines.push(`${p}=CARTESIAN_POINT('',(${fmtStepNum(cx)},${fmtStepNum(cy)},${fmtStepNum(cz)}));`);
      const ax = alloc();
      dataLines.push(`${ax}=AXIS2_PLACEMENT_3D('',${p},${zDir},${xDir});`);
      const cyl = alloc();
      dataLines.push(
        `${cyl}=RIGHT_CIRCULAR_CYLINDER('${label}',${ax},${fmtStepNum(h)},${fmtStepNum(r)});`,
      );
      repItems.push(cyl);
    } else if (solid.type === "cone") {
      const [cx = 0, cy = 0, cz = 0, br = 0, tr = 0, h = 0] = c;
      const p = alloc();
      dataLines.push(`${p}=CARTESIAN_POINT('',(${fmtStepNum(cx)},${fmtStepNum(cy)},${fmtStepNum(cz)}));`);
      const ax = alloc();
      dataLines.push(`${ax}=AXIS2_PLACEMENT_3D('',${p},${zDir},${xDir});`);
      const semiAngle = Math.atan2(tr - br, h);
      const cone = alloc();
      dataLines.push(
        `${cone}=RIGHT_CIRCULAR_CONE('${label}',${ax},${fmtStepNum(h)},${fmtStepNum(br)},${fmtStepNum(semiAngle)});`,
      );
      repItems.push(cone);
    } else if (solid.type === "torus") {
      const [cx = 0, cy = 0, cz = 0, R = 0, r = 0] = c;
      const p = alloc();
      dataLines.push(`${p}=CARTESIAN_POINT('',(${fmtStepNum(cx)},${fmtStepNum(cy)},${fmtStepNum(cz)}));`);
      const ax = alloc();
      dataLines.push(`${ax}=AXIS2_PLACEMENT_3D('',${p},${zDir},${xDir});`);
      const tor = alloc();
      dataLines.push(
        `${tor}=TORUS('${label}',${ax},${fmtStepNum(R)},${fmtStepNum(r)});`,
      );
      repItems.push(tor);
    } else {
      // Prism, revolution, boolean_result -> write real FACETED_BREP from mesh
      const mesh = tessellateEntity3D(solid);
      if (mesh.positions.length >= 9 && mesh.indices.length >= 3) {
        const ptIds: string[] = [];
        for (let i = 0; i < mesh.positions.length; i += 3) {
          const pid = alloc();
          dataLines.push(
            `${pid}=CARTESIAN_POINT('',(${fmtStepNum(mesh.positions[i])},${fmtStepNum(mesh.positions[i + 1])},${fmtStepNum(mesh.positions[i + 2])}));`,
          );
          ptIds.push(pid);
        }
        const faceIds: string[] = [];
        const triCount = Math.floor(mesh.indices.length / 3);
        for (let t = 0; t < triCount; t++) {
          const ia = mesh.indices[t * 3];
          const ib = mesh.indices[t * 3 + 1];
          const ic = mesh.indices[t * 3 + 2];
          if (ia === ib || ib === ic || ia === ic) continue;
          const a = ptIds[ia];
          const b = ptIds[ib];
          const cc = ptIds[ic];
          if (!a || !b || !cc) continue;
          const loop = alloc();
          dataLines.push(`${loop}=POLY_LOOP('',(${a},${b},${cc}));`);
          const bound = alloc();
          dataLines.push(`${bound}=FACE_OUTER_BOUND('',${loop},.T.);`);
          const face = alloc();
          dataLines.push(`${face}=FACE('',(${bound}));`);
          faceIds.push(face);
        }
        if (faceIds.length > 0) {
          const shell = alloc();
          dataLines.push(`${shell}=CLOSED_SHELL('',(${faceIds.join(",")}));`);
          const brep = alloc();
          dataLines.push(`${brep}=FACETED_BREP('${label}',${shell});`);
          repItems.push(brep);
        }
      }
    }
  });

  const shapeRep = alloc();
  dataLines.push(
    `${shapeRep}=SHAPE_REPRESENTATION('CAD_MCP_MODEL',(${repItems.join(",")}),${geomCtx});`,
  );
  const sdr = alloc();
  dataLines.push(`${sdr}=SHAPE_DEFINITION_REPRESENTATION(${pds},${shapeRep});`);

  return [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('CAD-MCP-SERVER 3D Model'),'2;1');",
    `FILE_NAME('model.step','${timestamp}',('cad-mcp-server'),('CAD-MCP'),'CAD-MCP-SERVER','OCCT/STEP-AP214','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    "ENDSEC;",
    "DATA;",
    ...dataLines,
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");
}

function embedStepMetadataComment(stepText: string, solids: CadEntityLike[]): string {
  const payload = Buffer.from(
    JSON.stringify(solids.map(serializeEntityRecord)),
    "utf8",
  ).toString("base64");
  const comment = `/* CAD_MCP_SOLID_DATA:${payload} */`;
  const idx = stepText.lastIndexOf("END-ISO-10303-21;");
  if (idx !== -1) {
    return `${stepText.slice(0, idx)}${comment}\n${stepText.slice(idx)}`;
  }
  return `${stepText}\n${comment}`;
}

function extractStepMetadataComment(text: string): NewEntity3D[] | null {
  const match = text.match(/\/\*\s*CAD_MCP_SOLID_DATA:([A-Za-z0-9+/=]+)\s*\*\//);
  if (!match) return null;
  try {
    const json = Buffer.from(match[1], "base64").toString("utf8");
    const records = JSON.parse(json) as SerializedSolidRecord[];
    if (Array.isArray(records)) {
      return records.map((rec) => deserializeEntityRecord(rec, "step-import"));
    }
  } catch {
    return null;
  }
  return null;
}

function tryImportStepWithOcct(oc: OcctAny, text: string): NewEntity3D[] | null {
  const filename = makeShortOcctFilename("i", "stp");
  try {
    oc.FS.writeFile(`/${filename}`, text);
    const reader = new oc.STEPControl_Reader_1();
    const status = reader.ReadFile(filename);
    const doneVal = oc.IFSelect_ReturnStatus?.IFSelect_RetDone?.value;
    const ok =
      status === oc.IFSelect_ReturnStatus?.IFSelect_RetDone ||
      (doneVal !== undefined && status?.value === doneVal);
    if (!ok) {
      return null;
    }
    reader.TransferRoots();
    const oneShape = reader.OneShape();
    if (!oneShape || (typeof oneShape.IsNull === "function" && oneShape.IsNull())) {
      return null;
    }

    // Extract individual solids if compound, else use oneShape if it contains valid faces
    const shapes: unknown[] = [];
    const exp = new oc.TopExp_Explorer_2(
      oneShape,
      oc.TopAbs_ShapeEnum.TopAbs_SOLID,
      oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
    );
    while (exp.More()) {
      shapes.push(oc.TopoDS.Solid_1(exp.Current()));
      exp.Next();
    }
    if (shapes.length === 0) {
      const faceExp = new oc.TopExp_Explorer_2(
        oneShape,
        oc.TopAbs_ShapeEnum.TopAbs_FACE,
        oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
      );
      if (!faceExp.More()) {
        return null;
      }
      shapes.push(oneShape);
    }

    const imported: NewEntity3D[] = [];
    for (const s of shapes) {
      const occtBrep = serializeOcctShapeToBrep(oc, s);
      const metrics = computeOcctMetricsForShape(oc, s, "boolean_result", true);
      if (metrics.bbox) {
        const dx = snapZero(metrics.bbox.max[0] - metrics.bbox.min[0]);
        const dy = snapZero(metrics.bbox.max[1] - metrics.bbox.min[1]);
        const dz = snapZero(metrics.bbox.max[2] - metrics.bbox.min[2]);
        const hasGeometry =
          (metrics.volume ?? 0) > 1e-9 || (metrics.surfaceArea ?? 0) > 1e-9;
        if (hasGeometry && (dx > 0 || dy > 0 || dz > 0)) {
          imported.push({
            type: "boolean_result",
            coords: [
              metrics.bbox.min[0],
              metrics.bbox.min[1],
              metrics.bbox.min[2],
              dx,
              dy,
              dz,
            ],
            properties: {
              source: "step-occt-import",
              ...(occtBrep ? { occtBrep } : {}),
              occtMetrics: metrics,
            },
          });
        }
      }
    }
    return imported;
  } catch {
    return null;
  } finally {
    try {
      oc.FS.unlink(`/${filename}`);
    } catch {
      // ignore cleanup error
    }
  }
}

function parseIsoStepPureJs(text: string): NewEntity3D[] {
  const points = new Map<string, [number, number, number]>();
  const placements = new Map<string, [number, number, number]>();

  // Parse CARTESIAN_POINT entries
  const ptRegex =
    /(#\d+)\s*=\s*CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([^)]+)\s*\)\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = ptRegex.exec(text)) !== null) {
    const nums = m[2].split(",").map((s) => Number(s.trim()));
    if (nums.length >= 3 && nums.every(Number.isFinite)) {
      points.set(m[1], [nums[0], nums[1], nums[2]]);
    }
  }

  // Parse AXIS2_PLACEMENT_3D entries
  const axRegex =
    /(#\d+)\s*=\s*AXIS2_PLACEMENT_3D\s*\(\s*'[^']*'\s*,\s*(#\d+)/gi;
  while ((m = axRegex.exec(text)) !== null) {
    const pt = points.get(m[2]);
    if (pt) {
      placements.set(m[1], pt);
    }
  }

  const solids: NewEntity3D[] = [];

  // BLOCK('name', #ax, xLen, yLen, zLen)
  const blockRegex =
    /BLOCK\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi;
  while ((m = blockRegex.exec(text)) !== null) {
    const origin = placements.get(m[1]) ?? [0, 0, 0];
    const [w, h, d] = [Number(m[2]), Number(m[3]), Number(m[4])];
    if ([w, h, d].every((v) => Number.isFinite(v) && v > 0)) {
      solids.push({
        type: "box",
        coords: [origin[0], origin[1], origin[2], w, h, d],
        properties: { source: "step-iso-import" },
      });
    }
  }

  // SPHERE('name', radius, #centerPt)
  const sphRegex = /SPHERE\s*\(\s*'[^']*'\s*,\s*([^,]+)\s*,\s*(#\d+)\s*\)/gi;
  while ((m = sphRegex.exec(text)) !== null) {
    const r = Number(m[1]);
    const center = points.get(m[2]) ?? placements.get(m[2]) ?? [0, 0, 0];
    if (Number.isFinite(r) && r > 0) {
      solids.push({
        type: "sphere",
        coords: [center[0], center[1], center[2], r],
        properties: { source: "step-iso-import" },
      });
    }
  }

  // RIGHT_CIRCULAR_CYLINDER('name', #ax, height, radius)
  const cylRegex =
    /RIGHT_CIRCULAR_CYLINDER\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi;
  while ((m = cylRegex.exec(text)) !== null) {
    const origin = placements.get(m[1]) ?? [0, 0, 0];
    const h = Number(m[2]);
    const r = Number(m[3]);
    if (Number.isFinite(r) && r > 0 && Number.isFinite(h) && h > 0) {
      solids.push({
        type: "cylinder",
        coords: [origin[0], origin[1], origin[2], r, h],
        properties: { source: "step-iso-import" },
      });
    }
  }

  // RIGHT_CIRCULAR_CONE('name', #ax, height, radius, semiAngle)
  const coneRegex =
    /RIGHT_CIRCULAR_CONE\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi;
  while ((m = coneRegex.exec(text)) !== null) {
    const origin = placements.get(m[1]) ?? [0, 0, 0];
    const h = Number(m[2]);
    const br = Number(m[3]);
    const semiAngle = Number(m[4]);
    const tr = Math.max(0, snapZero(br + h * Math.tan(semiAngle)));
    if (Number.isFinite(h) && h > 0 && (br > 0 || tr > 0)) {
      solids.push({
        type: "cone",
        coords: [origin[0], origin[1], origin[2], br, tr, h],
        properties: { source: "step-iso-import" },
      });
    }
  }

  // TORUS('name', #ax, majorR, minorR)
  const torRegex =
    /TORUS\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi;
  while ((m = torRegex.exec(text)) !== null) {
    const origin = placements.get(m[1]) ?? [0, 0, 0];
    const R = Number(m[2]);
    const r = Number(m[3]);
    if (Number.isFinite(R) && R > 0 && Number.isFinite(r) && r > 0 && r < R) {
      solids.push({
        type: "torus",
        coords: [origin[0], origin[1], origin[2], R, r],
        properties: { source: "step-iso-import" },
      });
    }
  }

  // Never collapse arbitrary CARTESIAN_POINT records from external B-Rep STEP files
  // into a single bounding box. Explicit CSG solids above are the only pure-JS fallback.
  return solids;
}

function parseLegacyStepLines(text: string): NewEntity3D[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith("//"));

  const solids: NewEntity3D[] = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const keyword = parts[0]?.toUpperCase();
    const nums = parts.slice(1).map(Number);
    if (nums.some((n) => !Number.isFinite(n))) continue;

    if (keyword === "BOX") {
      if (nums.length >= 6) {
        solids.push({
          type: "box",
          coords: [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]],
        });
      } else if (nums.length >= 3) {
        solids.push({
          type: "box",
          coords: [0, 0, 0, nums[0], nums[1], nums[2]],
        });
      }
    } else if (keyword === "SPHERE") {
      if (nums.length >= 4) {
        solids.push({
          type: "sphere",
          coords: [nums[0], nums[1], nums[2], nums[3]],
        });
      } else if (nums.length >= 1) {
        solids.push({ type: "sphere", coords: [0, 0, 0, nums[0]] });
      }
    } else if (keyword === "CYLINDER") {
      if (nums.length >= 5) {
        solids.push({
          type: "cylinder",
          coords: [nums[0], nums[1], nums[2], nums[3], nums[4]],
        });
      } else if (nums.length >= 2) {
        solids.push({
          type: "cylinder",
          coords: [0, 0, 0, nums[0], nums[1]],
        });
      }
    } else if (keyword === "CONE" && nums.length >= 6) {
      solids.push({
        type: "cone",
        coords: [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]],
      });
    } else if (keyword === "TORUS" && nums.length >= 5) {
      solids.push({
        type: "torus",
        coords: [nums[0], nums[1], nums[2], nums[3], nums[4]],
      });
    } else if (keyword === "PRISM" && nums.length >= 5) {
      solids.push({
        type: "prism",
        coords: [nums[0], nums[1], nums[2], nums[3], nums[4]],
      });
    } else if (keyword === "REVOLUTION" && nums.length >= 4) {
      solids.push({
        type: "revolution",
        coords: [nums[0], nums[1], nums[2], nums[3], nums[4] ?? Math.PI * 2],
      });
    } else if (keyword === "BOOLEAN_RESULT" && nums.length >= 6) {
      solids.push({
        type: "boolean_result",
        coords: [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]],
      });
    }
  }
  return solids;
}

export function exportStepLikeContent(
  entities: CadEntityLike[],
  geometryEngine?: GeometryEngine,
): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  const oc = resolveOcctModuleSync(geometryEngine);
  let stepBody: string | null = null;
  if (oc && solids.length > 0) {
    stepBody = tryExportStepWithOcct(oc, solids, geometryEngine);
  }
  if (!stepBody) {
    stepBody = generatePureIsoStepContent(solids);
  }
  return embedStepMetadataComment(stepBody, solids);
}

export async function exportStepContentAsync(
  entities: CadEntityLike[],
  geometryEngine?: GeometryEngine,
): Promise<string> {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  const oc = await resolveOcctModuleAsync(geometryEngine);
  let stepBody: string | null = null;
  if (oc && solids.length > 0) {
    stepBody = tryExportStepWithOcct(oc, solids, geometryEngine);
  }
  if (!stepBody) {
    stepBody = generatePureIsoStepContent(solids);
  }
  return embedStepMetadataComment(stepBody, solids);
}

export function parseStepLikeContent(
  content: string,
  geometryEngine?: GeometryEngine,
): NewEntity3D[] {
  const trimmed = content.trim();
  if (trimmed === "") {
    return [];
  }

  // 1. Check lossless CAD-MCP STEP metadata comment (preserves exact entity types & OCCT metrics)
  if (trimmed.includes("ISO-10303-21")) {
    const embedded = extractStepMetadataComment(trimmed);
    if (embedded !== null) {
      return embedded;
    }
    // 2. If OCCT is loaded, parse genuine external ISO-10303-21 STEP B-Rep
    const oc = resolveOcctModuleSync(geometryEngine);
    if (oc) {
      const occtSolids = tryImportStepWithOcct(oc, trimmed);
      if (occtSolids && occtSolids.length > 0) {
        return occtSolids;
      }
    }
    // 3. Pure-JS ISO-10303-21 STEP parser (explicit CSG primitives only; never collapses B-Rep points to a box)
    const isoSolids = parseIsoStepPureJs(trimmed);
    if (isoSolids.length > 0) {
      return isoSolids;
    }
    if (!oc) {
      throw new Error(
        "Cannot import external ISO-10303-21 STEP file without initialized OCCT kernel (use parseStepContentAsync or initialize OCCT first); refusing to approximate CARTESIAN_POINT records as a bounding box",
      );
    }
    throw new Error(
      "ISO-10303-21 STEP file contained no importable 3D solid geometry",
    );
  }

  // 4. Legacy text line format (supports both 6-arg origin+size and 3-arg size)
  const legacySolids = parseLegacyStepLines(trimmed);
  if (legacySolids.length > 0) {
    return legacySolids;
  }

  throw new Error(
    "Invalid STEP content: expected ISO-10303-21 STEP file or valid solid declarations",
  );
}

export async function parseStepContentAsync(
  content: string,
  geometryEngine?: GeometryEngine,
): Promise<NewEntity3D[]> {
  const trimmed = content.trim();
  if (trimmed === "") return [];

  if (trimmed.includes("ISO-10303-21")) {
    const embedded = extractStepMetadataComment(trimmed);
    if (embedded !== null) {
      return embedded;
    }
    const oc = await resolveOcctModuleAsync(geometryEngine);
    if (oc) {
      const occtSolids = tryImportStepWithOcct(oc, trimmed);
      if (occtSolids && occtSolids.length > 0) {
        return occtSolids;
      }
    }
    const isoSolids = parseIsoStepPureJs(trimmed);
    if (isoSolids.length > 0) {
      return isoSolids;
    }
    if (!oc) {
      throw new Error(
        "Cannot import external ISO-10303-21 STEP file: OCCT kernel is unavailable; refusing to approximate CARTESIAN_POINT records as a bounding box",
      );
    }
    throw new Error(
      "ISO-10303-21 STEP file contained no importable 3D solid geometry",
    );
  }

  return parseStepLikeContent(content, geometryEngine);
}

// ============================================================================
// Compliant IGES 5.3 (80-column fixed format: S / G / D / P / T sections)
// ============================================================================

function formatIgesLine(content: string, section: "S" | "G" | "D" | "P" | "T", seq: number): string {
  const body = content.slice(0, 72).padEnd(72, " ");
  const seqStr = String(seq).padStart(7, "0");
  return `${body}${section}${seqStr}`;
}

function formatHollerith(str: string): string {
  return `${str.length}H${str}`;
}

function buildEmptyIges80Col(): string {
  const lines: string[] = [];
  const startLines = ["CAD-MCP-SERVER IGES 5.3 Export (Empty Model)"];
  startLines.forEach((s, idx) => lines.push(formatIgesLine(s, "S", idx + 1)));

  const timestamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
  const globalData = [
    "1H,",
    "1H;",
    formatHollerith("CAD_MCP_MODEL"),
    formatHollerith("model.igs"),
    formatHollerith("CAD-MCP-SERVER"),
    formatHollerith("CAD-MCP-IGES-5.3"),
    "32", "38", "6", "308", "15",
    formatHollerith("CAD_MCP_MODEL"),
    "1.0",
    "2",
    formatHollerith("MM"),
    "1", "0.01",
    formatHollerith(timestamp),
    "1.0E-06", "10000.0",
    formatHollerith("cad-mcp-server"),
    formatHollerith("CAD-MCP"),
    "11", "0",
    formatHollerith(timestamp),
    ";",
  ].join(",");

  const globalLines: string[] = [];
  for (let i = 0; i < globalData.length; i += 72) {
    globalLines.push(globalData.slice(i, i + 72));
  }
  globalLines.forEach((g, idx) => lines.push(formatIgesLine(g, "G", idx + 1)));

  const term =
    `S${String(startLines.length).padStart(7, "0")}` +
    `G${String(globalLines.length).padStart(7, "0")}` +
    `D0000000P0000000`;
  lines.push(formatIgesLine(term, "T", 1));
  return lines.join("\n");
}

function exportIgesWithOcctOrThrow(
  oc: OcctAny,
  solids: CadEntityLike[],
  geometryEngine?: GeometryEngine,
): string {
  const shapes: unknown[] = [];
  for (const solid of solids) {
    const shape = buildOcctShapeForExport(oc, solid, geometryEngine);
    if (!shape) {
      throw new Error(
        `Cannot export solid "${solid.id ?? solid.type}" (${solid.type}) to IGES: unable to construct exact OCCT B-Rep geometry (refusing to substitute a bounding-box wireframe)`,
      );
    }
    shapes.push(shape);
  }

  const filename = makeShortOcctFilename("g", "igs");
  try {
    // Use IGES B-Rep Manifold Solid mode (modecr = 1) with millimeter units ("MM", length 2 <= 10 SSO limit)
    const writer =
      typeof oc.IGESControl_Writer_2 === "function"
        ? new oc.IGESControl_Writer_2("MM", 1)
        : new oc.IGESControl_Writer_1();
    for (const shape of shapes) {
      const added = writer.AddShape(shape);
      if (added === false) {
        throw new Error("OCCT IGESControl_Writer rejected solid shape");
      }
    }
    const wrote = writer.Write_2(filename, false);
    if (wrote === false) {
      throw new Error("OCCT IGESControl_Writer failed to write IGES file");
    }
    const raw = oc.FS.readFile(`/${filename}`, { encoding: "utf8" }) as string;
    if (typeof raw !== "string" || !isValidIgesFormat(raw)) {
      throw new Error("OCCT IGESControl_Writer produced invalid IGES output");
    }

    // Prepend CAD-MCP Start lines while renumbering S-section and updating T-section count
    const rawLines = raw.split(/\r?\n/).filter((l) => l.length > 0);
    const sLines: string[] = [];
    const otherLines: string[] = [];
    for (const l of rawLines) {
      if (l.length >= 73 && l[72] === "S") {
        sLines.push(l.slice(0, 72).trimEnd());
      } else if (l.length >= 73 && l[72] === "T") {
        // Recompute terminate line below
      } else {
        otherLines.push(l);
      }
    }
    const metaB64 = Buffer.from(
      JSON.stringify(solids.map(serializeEntityRecord)),
      "utf8",
    ).toString("base64");
    const chunkSize = 56;
    const chunkCount = Math.max(1, Math.ceil(metaB64.length / chunkSize));
    sLines.push(`CAD_MCP_META_BEGIN:${chunkCount}`);
    for (let i = 0; i < metaB64.length; i += chunkSize) {
      sLines.push(`M:${metaB64.slice(i, i + chunkSize)}`);
    }
    sLines.push("CAD_MCP_META_END");

    const gCount = otherLines.filter((l) => l[72] === "G").length;
    const dCount = otherLines.filter((l) => l[72] === "D").length;
    const pCount = otherLines.filter((l) => l[72] === "P").length;

    const finalLines = [
      ...sLines.map((s, idx) => formatIgesLine(s, "S", idx + 1)),
      ...otherLines,
      formatIgesLine(
        `S${String(sLines.length).padStart(7, "0")}G${String(gCount).padStart(7, "0")}D${String(dCount).padStart(7, "0")}P${String(pCount).padStart(7, "0")}`,
        "T",
        1,
      ),
    ];
    return finalLines.join("\n");
  } finally {
    try {
      oc.FS.unlink(`/${filename}`);
    } catch {
      // ignore cleanup error
    }
  }
}

function extractIgesEmbeddedMetadata(content: string): NewEntity3D[] | null {
  const lines = content.split(/\r?\n/);
  let collecting = false;
  const chunks: string[] = [];
  for (const line of lines) {
    if (line.length >= 73 && line[72] === "S") {
      const body = line.slice(0, 72).trim();
      if (body.startsWith("CAD_MCP_META_BEGIN:")) {
        collecting = true;
        continue;
      }
      if (body === "CAD_MCP_META_END") {
        collecting = false;
        break;
      }
      if (collecting && body.startsWith("M:")) {
        chunks.push(body.slice(2));
      }
    }
  }
  if (chunks.length === 0) return null;
  try {
    const json = Buffer.from(chunks.join(""), "base64").toString("utf8");
    const records = JSON.parse(json) as SerializedSolidRecord[];
    if (Array.isArray(records)) {
      return records.map((rec) => deserializeEntityRecord(rec, "iges-import"));
    }
  } catch {
    return null;
  }
  return null;
}

function isValidIgesFormat(content: string): boolean {
  const lines = content.split(/\r?\n/).filter((l) => l.length >= 73);
  const hasG = lines.some((l) => l[72] === "G");
  const hasT = lines.some((l) => l[72] === "T");
  return hasG && hasT;
}

function tryImportIgesWithOcct(oc: OcctAny, text: string): NewEntity3D[] | null {
  const filename = makeShortOcctFilename("j", "igs");
  try {
    oc.FS.writeFile(`/${filename}`, text);
    const reader = new oc.IGESControl_Reader_1();
    const status = reader.ReadFile(filename);
    const doneVal = oc.IFSelect_ReturnStatus?.IFSelect_RetDone?.value;
    const ok =
      status === oc.IFSelect_ReturnStatus?.IFSelect_RetDone ||
      (doneVal !== undefined && status?.value === doneVal);
    if (!ok) {
      return null;
    }
    reader.TransferRoots();
    const oneShape = reader.OneShape();
    if (!oneShape || (typeof oneShape.IsNull === "function" && oneShape.IsNull())) {
      return null;
    }

    const shapes: unknown[] = [];
    const exp = new oc.TopExp_Explorer_2(
      oneShape,
      oc.TopAbs_ShapeEnum.TopAbs_SOLID,
      oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
    );
    while (exp.More()) {
      shapes.push(oc.TopoDS.Solid_1(exp.Current()));
      exp.Next();
    }
    if (shapes.length === 0) {
      const faceExp = new oc.TopExp_Explorer_2(
        oneShape,
        oc.TopAbs_ShapeEnum.TopAbs_FACE,
        oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
      );
      if (!faceExp.More()) {
        return null;
      }
      shapes.push(oneShape);
    }

    const imported: NewEntity3D[] = [];
    for (const s of shapes) {
      const occtBrep = serializeOcctShapeToBrep(oc, s);
      const metrics = computeOcctMetricsForShape(oc, s, "boolean_result", true);
      if (!metrics.bbox) continue;
      const dx = snapZero(metrics.bbox.max[0] - metrics.bbox.min[0]);
      const dy = snapZero(metrics.bbox.max[1] - metrics.bbox.min[1]);
      const dz = snapZero(metrics.bbox.max[2] - metrics.bbox.min[2]);
      const hasGeometry =
        (metrics.volume ?? 0) > 1e-9 || (metrics.surfaceArea ?? 0) > 1e-9;
      if (hasGeometry && (dx > 0 || dy > 0 || dz > 0)) {
        imported.push({
          type: "boolean_result",
          coords: [
            metrics.bbox.min[0],
            metrics.bbox.min[1],
            metrics.bbox.min[2],
            dx,
            dy,
            dz,
          ],
          properties: {
            source: "iges-occt-import",
            ...(occtBrep ? { occtBrep } : {}),
            occtMetrics: metrics,
          },
        });
      }
    }
    return imported;
  } catch {
    return null;
  } finally {
    try {
      oc.FS.unlink(`/${filename}`);
    } catch {
      // ignore cleanup error
    }
  }
}

export function exportIgesContent(
  entities: CadEntityLike[],
  geometryEngine?: GeometryEngine,
): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  if (solids.length === 0) {
    return buildEmptyIges80Col();
  }
  const oc = resolveOcctModuleSync(geometryEngine);
  if (!oc) {
    throw new Error(
      "Cannot export IGES without initialized OCCT kernel (use exportIgesContentAsync or initialize OCCT first); refusing to substitute bounding-box wireframes",
    );
  }
  return exportIgesWithOcctOrThrow(oc, solids, geometryEngine);
}

export async function exportIgesContentAsync(
  entities: CadEntityLike[],
  geometryEngine?: GeometryEngine,
): Promise<string> {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  if (solids.length === 0) {
    return buildEmptyIges80Col();
  }
  const oc = await resolveOcctModuleAsync(geometryEngine);
  if (!oc) {
    throw new Error(
      "IGES export failed: OCCT backend is unavailable; refusing to substitute bounding-box wireframes",
    );
  }
  return exportIgesWithOcctOrThrow(oc, solids, geometryEngine);
}

export function parseIgesContent(
  content: string,
  geometryEngine?: GeometryEngine,
): NewEntity3D[] {
  const trimmed = content.trim();
  if (trimmed === "") return [];

  if (!isValidIgesFormat(content)) {
    throw new Error(
      "Invalid IGES content: missing required 80-column Global (G) and Terminate (T) sections",
    );
  }

  const embedded = extractIgesEmbeddedMetadata(content);
  if (embedded !== null) {
    return embedded;
  }

  const oc = resolveOcctModuleSync(geometryEngine);
  if (!oc) {
    throw new Error(
      "Cannot import external IGES file without initialized OCCT kernel (use parseIgesContentAsync or initialize OCCT first); refusing to approximate IGES records as a bounding box",
    );
  }

  const occtSolids = tryImportIgesWithOcct(oc, content);
  if (occtSolids && occtSolids.length > 0) {
    return occtSolids;
  }

  throw new Error("IGES file contained no importable 3D geometry");
}

export async function parseIgesContentAsync(
  content: string,
  geometryEngine?: GeometryEngine,
): Promise<NewEntity3D[]> {
  const trimmed = content.trim();
  if (trimmed === "") return [];

  if (!isValidIgesFormat(content)) {
    throw new Error(
      "Invalid IGES content: missing required 80-column Global (G) and Terminate (T) sections",
    );
  }

  const embedded = extractIgesEmbeddedMetadata(content);
  if (embedded !== null) {
    return embedded;
  }

  const oc = await resolveOcctModuleAsync(geometryEngine);
  if (!oc) {
    throw new Error(
      "Cannot import external IGES file: OCCT kernel is unavailable; refusing to approximate IGES records as a bounding box",
    );
  }

  const occtSolids = tryImportIgesWithOcct(oc, content);
  if (occtSolids && occtSolids.length > 0) {
    return occtSolids;
  }

  throw new Error("IGES file contained no importable 3D geometry");
}
