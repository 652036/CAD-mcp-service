import type { Entity, Entity3D, NewEntity3D } from "../core/types.js";
import { getLoadedOcctModuleSync, getSharedOpenCascadeAdapter } from "../core/OpenCascadeAdapter.js";
import {
  buildStandalonePrimitiveShapeOcct, computeOcctMetricsForShape, deserializeOcctShapeFromBrep,
  serializeOcctShapeToBrep, withOcctTempFile, type GeometryEngine,
} from "../core/GeometryEngine.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { getStoredOcctMetrics } from "../utils/solidMetrics.js";
import { snapZero } from "../utils/common.js";
import { tessellateEntity3D, type CadEntityLike } from "./StlParser.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcctAny = Record<string, any>;
type SerializedSolidRecord = Record<string, unknown> & { type: Entity3D["type"]; coords: number[]; layer?: string };

const snap = (n: number) => (Number.isFinite(n) ? snapZero(n, 1e-11) : 0);
const fmtStepNum = (n: number) => { const v = snap(n); return Number.isInteger(v) ? `${v}.` : Number(v.toFixed(6)).toString(); };
const isOcctRetDone = (oc: OcctAny, status: unknown) => {
  const done = oc.IFSelect_ReturnStatus?.IFSelect_RetDone;
  return status === done || (done?.value !== undefined && (status as { value?: unknown })?.value === done.value);
};

const PROP_STR_KEYS = ["operation", "occtBrep", "profileType"] as const;
const PROP_NUM_KEYS = ["profileArea", "profilePerimeter", "angle", "centroidRadius"] as const;
const METRIC_KEYS = ["volume", "surfaceArea", "centroid", "bbox", "mesh"] as const;

function serializeEntityRecord(entity: CadEntityLike): SerializedSolidRecord {
  const rec: SerializedSolidRecord = { type: entity.type as Entity3D["type"], coords: [...entity.coords] };
  if (entity.layer) rec.layer = entity.layer;
  const p = entity.properties;
  if (p) {
    for (const k of PROP_STR_KEYS) if (typeof p[k] === "string" && (k !== "occtBrep" || (p[k] as string).length > 0)) rec[k] = p[k];
    for (const k of PROP_NUM_KEYS) if (typeof p[k] === "number" && Number.isFinite(p[k])) rec[k] = p[k];
    if (p.axis && typeof p.axis === "object") rec.axis = p.axis;
  }
  const m = getStoredOcctMetrics(entity as Entity);
  if (m) {
    if (typeof m.volume === "number" && Number.isFinite(m.volume)) rec.volume = m.volume;
    if (typeof m.surfaceArea === "number" && Number.isFinite(m.surfaceArea)) rec.surfaceArea = m.surfaceArea;
    if (m.centroid) rec.centroid = m.centroid;
    if (m.bbox) rec.bbox = m.bbox;
    if (m.mesh && m.mesh.positions.length <= 24000) rec.mesh = { positions: m.mesh.positions, indices: m.mesh.indices };
  }
  return rec;
}

function deserializeEntityRecord(rec: SerializedSolidRecord, source: string): NewEntity3D {
  const props: Record<string, unknown> = { source };
  for (const k of [...PROP_STR_KEYS, ...PROP_NUM_KEYS, "axis"]) if (rec[k] !== undefined) props[k] = rec[k];
  const metrics: Record<string, unknown> = {};
  for (const k of METRIC_KEYS) if (rec[k] !== undefined) metrics[k] = rec[k];
  if (Object.keys(metrics).length > 0) props.occtMetrics = metrics;
  return {
    type: rec.type,
    coords: rec.coords.map((v) => snap(Number(v))),
    ...(rec.layer ? { layer: rec.layer } : {}),
    properties: props,
  };
}

const resolveOcctSync = (ge?: GeometryEngine) => (ge?.getLoadedOcctModule() ?? getLoadedOcctModuleSync()) as OcctAny | null;
async function resolveOcctAsync(ge?: GeometryEngine): Promise<OcctAny | null> {
  if (ge) { const oc = await ge.ensureOcctModule(); if (oc) return oc as OcctAny; }
  const adapter = getSharedOpenCascadeAdapter();
  return (await adapter.getStatus()).available ? (adapter.getLoadedModule() as OcctAny | null) : null;
}

function resolveShapeForExport(oc: OcctAny, entity: CadEntityLike, ge?: GeometryEngine): unknown | null {
  try {
    if (ge && entity.id && is3dEntity(entity as Entity)) {
      const s = ge.getOrBuildShapeSync(oc, entity as Entity3D);
      if (s) return s;
    }
    const brep = entity.properties?.occtBrep;
    if (typeof brep === "string" && brep.trim()) {
      const restored = deserializeOcctShapeFromBrep(oc, brep);
      if (restored) return restored;
    }
    return buildStandalonePrimitiveShapeOcct(oc, entity) ?? null;
  } catch { return null; }
}

function occtWriteExchange(format: "step" | "iges", oc: OcctAny, solids: CadEntityLike[], ge?: GeometryEngine): string | null {
  if (!solids.length) return null;
  const shapes: unknown[] = [];
  for (const solid of solids) {
    const shape = resolveShapeForExport(oc, solid, ge);
    if (!shape) {
      if (format === "iges") {
        throw new Error(`Cannot export solid "${solid.id ?? solid.type}" (${solid.type}) to IGES: unable to construct exact OCCT B-Rep geometry (refusing to substitute a bounding-box wireframe)`);
      }
      return null;
    }
    shapes.push(shape);
  }
  try {
    return withOcctTempFile(oc, format === "step" ? "s" : "g", format === "step" ? "stp" : "igs", (filename) => {
      if (format === "step") {
        const w = new oc.STEPControl_Writer_1();
        for (const s of shapes) w.Transfer(s, oc.STEPControl_StepModelType.STEPControl_AsIs, true);
        if (!isOcctRetDone(oc, w.Write(filename))) return null;
        const raw = oc.FS.readFile(`/${filename}`, { encoding: "utf8" }) as string;
        return typeof raw === "string" && raw.includes("ISO-10303-21") ? raw : null;
      }
      const w = typeof oc.IGESControl_Writer_2 === "function" ? new oc.IGESControl_Writer_2("MM", 1) : new oc.IGESControl_Writer_1();
      for (const s of shapes) if (w.AddShape(s) === false) throw new Error("OCCT IGESControl_Writer rejected solid shape");
      if (w.Write_2(filename, false) === false) throw new Error("OCCT IGESControl_Writer failed to write IGES file");
      const raw = oc.FS.readFile(`/${filename}`, { encoding: "utf8" }) as string;
      if (typeof raw !== "string" || !isValidIgesFormat(raw)) throw new Error("OCCT IGESControl_Writer produced invalid IGES output");
      return raw;
    });
  } catch (err) {
    if (format === "iges") throw err;
    return null;
  }
}

function occtReadExchange(format: "step" | "iges", oc: OcctAny, text: string): NewEntity3D[] | null {
  try {
    return withOcctTempFile(oc, format === "step" ? "i" : "j", format === "step" ? "stp" : "igs", (filename) => {
      oc.FS.writeFile(`/${filename}`, text);
      const reader = format === "step" ? new oc.STEPControl_Reader_1() : new oc.IGESControl_Reader_1();
      if (!isOcctRetDone(oc, reader.ReadFile(filename))) return null;
      reader.TransferRoots();
      const oneShape = reader.OneShape();
      if (!oneShape || (typeof oneShape.IsNull === "function" && oneShape.IsNull())) return null;

      const shapes: unknown[] = [];
      const exp = new oc.TopExp_Explorer_2(oneShape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
      while (exp.More()) { shapes.push(oc.TopoDS.Solid_1(exp.Current())); exp.Next(); }
      if (!shapes.length) {
        const fExp = new oc.TopExp_Explorer_2(oneShape, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
        if (!fExp.More()) return null;
        shapes.push(oneShape);
      }
      const imported: NewEntity3D[] = [];
      for (const s of shapes) {
        const occtBrep = serializeOcctShapeToBrep(oc, s);
        const metrics = computeOcctMetricsForShape(oc, s, "boolean_result", true);
        if (!metrics.bbox) continue;
        const [minX, minY, minZ] = metrics.bbox.min, [maxX, maxY, maxZ] = metrics.bbox.max;
        const dx = snap(maxX - minX), dy = snap(maxY - minY), dz = snap(maxZ - minZ);
        if (((metrics.volume ?? 0) > 1e-9 || (metrics.surfaceArea ?? 0) > 1e-9) && (dx > 0 || dy > 0 || dz > 0)) {
          imported.push({
            type: "boolean_result",
            coords: [minX, minY, minZ, dx, dy, dz],
            properties: {
              source: format === "step" ? "step-occt-import" : "iges-occt-import",
              ...(occtBrep ? { occtBrep } : {}),
              occtMetrics: metrics,
            },
          });
        }
      }
      return imported;
    });
  } catch { return null; }
}

// ============================================================================
// Pure-JS ISO-10303-21 STEP Export / Import & Lossless Metadata Round-Trip
// ============================================================================

function generatePureIsoStepContent(solids: CadEntityLike[]): string {
  const ts = new Date().toISOString().replace(/\.\d+Z$/, "");
  let nextId = 1;
  const data: string[] = [];
  const add = (expr: string) => { const id = `#${nextId++}`; data.push(`${id}=${expr};`); return id; };

  const appCtx = add("APPLICATION_CONTEXT('automotive design')");
  add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${appCtx})`);
  const prod = add(`PRODUCT('CAD_MCP_MODEL','CAD_MCP_MODEL','',(${add(`PRODUCT_CONTEXT('',${appCtx},'mechanical')`)}))`);
  const pd = add(`PRODUCT_DEFINITION('design','',${add(`PRODUCT_DEFINITION_FORMATION('','',${prod})`)},${add(`PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design')`)})`);
  const pds = add(`PRODUCT_DEFINITION_SHAPE('','',${pd})`);
  const lenU = add("(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))");
  const angU = add("(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))");
  const solU = add("(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())");
  const unc = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06),${lenU},'distance_accuracy_value','confusion accuracy')`);
  const ctx = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenU},${angU},${solU}))REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY'))`);
  const zDir = add("DIRECTION('',(0.,0.,1.))"), xDir = add("DIRECTION('',(1.,0.,0.))");
  const addPlace = (x: number, y: number, z: number) =>
    add(`AXIS2_PLACEMENT_3D('',${add(`CARTESIAN_POINT('',(${fmtStepNum(x)},${fmtStepNum(y)},${fmtStepNum(z)}))`)},${zDir},${xDir})`);
  const repItems: string[] = [addPlace(0, 0, 0)];

  solids.forEach((solid, idx) => {
    const label = `${solid.type}_${idx + 1}`, c = solid.coords ?? [], [x = 0, y = 0, z = 0] = c;
    if (solid.type === "box") {
      repItems.push(add(`BLOCK('${label}',${addPlace(x, y, z)},${fmtStepNum(c[3] ?? 0)},${fmtStepNum(c[4] ?? 0)},${fmtStepNum(c[5] ?? 0)})`));
    } else if (solid.type === "sphere") {
      repItems.push(add(`SPHERE('${label}',${fmtStepNum(c[3] ?? 0)},${add(`CARTESIAN_POINT('',(${fmtStepNum(x)},${fmtStepNum(y)},${fmtStepNum(z)}))`)})`));
    } else if (solid.type === "cylinder") {
      repItems.push(add(`RIGHT_CIRCULAR_CYLINDER('${label}',${addPlace(x, y, z)},${fmtStepNum(c[4] ?? 0)},${fmtStepNum(c[3] ?? 0)})`));
    } else if (solid.type === "cone") {
      const br = c[3] ?? 0, tr = c[4] ?? 0, h = c[5] ?? 0;
      repItems.push(add(`RIGHT_CIRCULAR_CONE('${label}',${addPlace(x, y, z)},${fmtStepNum(h)},${fmtStepNum(br)},${fmtStepNum(Math.atan2(tr - br, h))})`));
    } else if (solid.type === "torus") {
      repItems.push(add(`TORUS('${label}',${addPlace(x, y, z)},${fmtStepNum(c[3] ?? 0)},${fmtStepNum(c[4] ?? 0)})`));
    } else {
      // Full FACETED_BREP without face truncation (P1-5)
      const mesh = tessellateEntity3D(solid);
      if (mesh.positions.length >= 9 && mesh.indices.length >= 3) {
        const ptIds: string[] = [];
        for (let i = 0; i < mesh.positions.length; i += 3) {
          ptIds.push(add(`CARTESIAN_POINT('',(${fmtStepNum(mesh.positions[i])},${fmtStepNum(mesh.positions[i + 1])},${fmtStepNum(mesh.positions[i + 2])}))`));
        }
        const faceIds: string[] = [];
        for (let t = 0; t + 2 < mesh.indices.length; t += 3) {
          const a = ptIds[mesh.indices[t]], b = ptIds[mesh.indices[t + 1]], cc = ptIds[mesh.indices[t + 2]];
          if (a && b && cc && a !== b && b !== cc && a !== cc) {
            faceIds.push(add(`FACE('',(${add(`FACE_OUTER_BOUND('',${add(`POLY_LOOP('',(${a},${b},${cc}))`)},.T.)`)}))`));
          }
        }
        if (faceIds.length) repItems.push(add(`FACETED_BREP('${label}',${add(`CLOSED_SHELL('',(${faceIds.join(",")}))`)})`));
      }
    }
  });

  add(`SHAPE_DEFINITION_REPRESENTATION(${pds},${add(`SHAPE_REPRESENTATION('CAD_MCP_MODEL',(${repItems.join(",")}),${ctx})`)})`);
  return [
    "ISO-10303-21;", "HEADER;", "FILE_DESCRIPTION(('CAD-MCP-SERVER 3D Model'),'2;1');",
    `FILE_NAME('model.step','${ts}',('cad-mcp-server'),('CAD-MCP'),'CAD-MCP-SERVER','OCCT/STEP-AP214','');`,
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    "ENDSEC;", "DATA;", ...data, "ENDSEC;", "END-ISO-10303-21;",
  ].join("\n");
}

function decodeEmbeddedRecords(b64: string, source: string): NewEntity3D[] | null {
  try {
    const records = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as SerializedSolidRecord[];
    return Array.isArray(records) ? records.map((r) => deserializeEntityRecord(r, source)) : null;
  } catch { return null; }
}

const extractStepEmbedded = (text: string) => {
  const m = text.match(/\/\*\s*CAD_MCP_SOLID_DATA:([A-Za-z0-9+/=]+)\s*\*\//);
  return m ? decodeEmbeddedRecords(m[1], "step-import") : null;
};

function parseIsoStepPureJs(text: string): NewEntity3D[] {
  const pts = new Map<string, [number, number, number]>(), plc = new Map<string, [number, number, number]>();
  for (const m of text.matchAll(/(#\d+)\s*=\s*CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([^)]+)\s*\)\s*\)/gi)) {
    const n = m[2].split(",").map((s) => Number(s.trim()));
    if (n.length >= 3 && n.every(Number.isFinite)) pts.set(m[1], [n[0], n[1], n[2]]);
  }
  for (const m of text.matchAll(/(#\d+)\s*=\s*AXIS2_PLACEMENT_3D\s*\(\s*'[^']*'\s*,\s*(#\d+)/gi)) {
    const p = pts.get(m[2]); if (p) plc.set(m[1], p);
  }
  const solids: NewEntity3D[] = [];
  const push = (type: Entity3D["type"], coords: number[]) => solids.push({ type, coords, properties: { source: "step-iso-import" } });
  const org = (id: string) => plc.get(id) ?? [0, 0, 0];
  for (const m of text.matchAll(/BLOCK\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi)) {
    const [w, h, d] = [Number(m[2]), Number(m[3]), Number(m[4])];
    if (w > 0 && h > 0 && d > 0 && [w, h, d].every(Number.isFinite)) push("box", [...org(m[1]), w, h, d]);
  }
  for (const m of text.matchAll(/SPHERE\s*\(\s*'[^']*'\s*,\s*([^,]+)\s*,\s*(#\d+)\s*\)/gi)) {
    const r = Number(m[1]);
    if (Number.isFinite(r) && r > 0) push("sphere", [...(pts.get(m[2]) ?? org(m[2])), r]);
  }
  for (const m of text.matchAll(/RIGHT_CIRCULAR_CYLINDER\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi)) {
    const h = Number(m[2]), r = Number(m[3]);
    if (Number.isFinite(r) && r > 0 && Number.isFinite(h) && h > 0) push("cylinder", [...org(m[1]), r, h]);
  }
  for (const m of text.matchAll(/RIGHT_CIRCULAR_CONE\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi)) {
    const h = Number(m[2]), br = Number(m[3]), tr = Math.max(0, snap(br + h * Math.tan(Number(m[4]))));
    if (Number.isFinite(h) && h > 0 && (br > 0 || tr > 0)) push("cone", [...org(m[1]), br, tr, h]);
  }
  for (const m of text.matchAll(/TORUS\s*\(\s*'[^']*'\s*,\s*(#\d+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)/gi)) {
    const R = Number(m[2]), r = Number(m[3]);
    if (Number.isFinite(R) && R > 0 && Number.isFinite(r) && r > 0 && r < R) push("torus", [...org(m[1]), R, r]);
  }
  return solids;
}

const LEGACY_SPECS: Record<string, { type: Entity3D["type"]; full: number; short?: number; pad?: (n: number[]) => number[] }> = {
  BOX: { type: "box", full: 6, short: 3, pad: (n) => [0, 0, 0, n[0], n[1], n[2]] },
  SPHERE: { type: "sphere", full: 4, short: 1, pad: (n) => [0, 0, 0, n[0]] },
  CYLINDER: { type: "cylinder", full: 5, short: 2, pad: (n) => [0, 0, 0, n[0], n[1]] },
  CONE: { type: "cone", full: 6 },
  TORUS: { type: "torus", full: 5 },
  PRISM: { type: "prism", full: 5 },
  REVOLUTION: { type: "revolution", full: 5, short: 4, pad: (n) => [n[0], n[1], n[2], n[3], Math.PI * 2] },
  BOOLEAN_RESULT: { type: "boolean_result", full: 6 },
};

function parseLegacyStepLines(text: string): NewEntity3D[] {
  const solids: NewEntity3D[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const [kwRaw, ...rest] = line.split(/\s+/), spec = LEGACY_SPECS[kwRaw?.toUpperCase() ?? ""];
    const n = rest.map(Number);
    if (!spec || n.some((v) => !Number.isFinite(v))) continue;
    if (n.length >= spec.full) solids.push({ type: spec.type, coords: n.slice(0, spec.full) });
    else if (spec.short && spec.pad && n.length >= spec.short) solids.push({ type: spec.type, coords: spec.pad(n) });
  }
  return solids;
}

const occtUnavailableErr = (label: string, hint: string, isAsync: boolean, detail: string) =>
  new Error(isAsync ? `Cannot ${label}: OCCT kernel is unavailable; ${detail}` : `Cannot ${label} without initialized OCCT kernel (use ${hint} or initialize OCCT first); ${detail}`);

function finalizeStepExport(entities: CadEntityLike[], oc: OcctAny | null, ge?: GeometryEngine): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  const body = (oc && solids.length ? occtWriteExchange("step", oc, solids, ge) : null) ?? generatePureIsoStepContent(solids);
  const comment = `/* CAD_MCP_SOLID_DATA:${Buffer.from(JSON.stringify(solids.map(serializeEntityRecord)), "utf8").toString("base64")} */`;
  const idx = body.lastIndexOf("END-ISO-10303-21;");
  return idx !== -1 ? `${body.slice(0, idx)}${comment}\n${body.slice(idx)}` : `${body}\n${comment}`;
}

function finishIsoStepParse(trimmed: string, oc: OcctAny | null, isAsync: boolean): NewEntity3D[] {
  const occtSolids = oc ? occtReadExchange("step", oc, trimmed) : null;
  if (occtSolids?.length) return occtSolids;
  const isoSolids = parseIsoStepPureJs(trimmed);
  if (isoSolids.length) return isoSolids;
  if (!oc) throw occtUnavailableErr("import external ISO-10303-21 STEP file", "parseStepContentAsync", isAsync, "refusing to approximate CARTESIAN_POINT records as a bounding box");
  throw new Error("ISO-10303-21 STEP file contained no importable 3D solid geometry");
}

function parseNonIsoStep(trimmed: string): NewEntity3D[] {
  const legacy = parseLegacyStepLines(trimmed);
  if (legacy.length) return legacy;
  throw new Error("Invalid STEP content: expected ISO-10303-21 STEP file or valid solid declarations");
}

export const exportStepLikeContent = (entities: CadEntityLike[], ge?: GeometryEngine) => finalizeStepExport(entities, resolveOcctSync(ge), ge);
export const exportStepContentAsync = async (entities: CadEntityLike[], ge?: GeometryEngine) => finalizeStepExport(entities, await resolveOcctAsync(ge), ge);
export function parseStepLikeContent(content: string, ge?: GeometryEngine): NewEntity3D[] {
  const t = content.trim();
  if (!t) return [];
  return !t.includes("ISO-10303-21") ? parseNonIsoStep(t) : (extractStepEmbedded(t) ?? finishIsoStepParse(t, resolveOcctSync(ge), false));
}
export async function parseStepContentAsync(content: string, ge?: GeometryEngine): Promise<NewEntity3D[]> {
  const t = content.trim();
  if (!t) return [];
  return !t.includes("ISO-10303-21") ? parseNonIsoStep(t) : (extractStepEmbedded(t) ?? finishIsoStepParse(t, await resolveOcctAsync(ge), true));
}

// ============================================================================
// Compliant IGES 5.3 (80-column fixed format: S / G / D / P / T sections)
// ============================================================================

const fmtIges = (content: string, sec: "S" | "G" | "D" | "P" | "T", seq: number) =>
  `${content.slice(0, 72).padEnd(72, " ")}${sec}${String(seq).padStart(7, "0")}`;
const fmtH = (s: string) => `${s.length}H${s}`;

function isValidIgesFormat(content: string): boolean {
  const lines = content.split(/\r?\n/).filter((l) => l.length >= 73);
  return lines.some((l) => l[72] === "G") && lines.some((l) => l[72] === "T");
}

function buildEmptyIges80Col(): string {
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
  const gData = [
    "1H,", "1H;", fmtH("CAD_MCP_MODEL"), fmtH("model.igs"), fmtH("CAD-MCP-SERVER"), fmtH("CAD-MCP-IGES-5.3"),
    "32", "38", "6", "308", "15", fmtH("CAD_MCP_MODEL"), "1.0", "2", fmtH("MM"), "1", "0.01", fmtH(ts),
    "1.0E-06", "10000.0", fmtH("cad-mcp-server"), fmtH("CAD-MCP"), "11", "0", fmtH(ts), ";",
  ].join(",");
  const gLines: string[] = [];
  for (let i = 0; i < gData.length; i += 72) gLines.push(fmtIges(gData.slice(i, i + 72), "G", gLines.length + 1));
  return [
    fmtIges("CAD-MCP-SERVER IGES 5.3 Export (Empty Model)", "S", 1), ...gLines,
    fmtIges(`S0000001G${String(gLines.length).padStart(7, "0")}D0000000P0000000`, "T", 1),
  ].join("\n");
}

function injectIgesMetadata(raw: string, solids: CadEntityLike[]): string {
  const sLines: string[] = [], other: string[] = [];
  for (const l of raw.split(/\r?\n/)) {
    if (!l) continue;
    if (l.length >= 73 && l[72] === "S") sLines.push(l.slice(0, 72).trimEnd());
    else if (!(l.length >= 73 && l[72] === "T")) other.push(l);
  }
  const b64 = Buffer.from(JSON.stringify(solids.map(serializeEntityRecord)), "utf8").toString("base64");
  sLines.push(`CAD_MCP_META_BEGIN:${Math.max(1, Math.ceil(b64.length / 56))}`);
  for (let i = 0; i < b64.length; i += 56) sLines.push(`M:${b64.slice(i, i + 56)}`);
  sLines.push("CAD_MCP_META_END");
  const cnt = (sec: string) => String(other.filter((l) => l[72] === sec).length).padStart(7, "0");
  return [
    ...sLines.map((s, idx) => fmtIges(s, "S", idx + 1)), ...other,
    fmtIges(`S${String(sLines.length).padStart(7, "0")}G${cnt("G")}D${cnt("D")}P${cnt("P")}`, "T", 1),
  ].join("\n");
}

function extractIgesMetadata(content: string): NewEntity3D[] | null {
  let collecting = false;
  const chunks: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (line.length < 73 || line[72] !== "S") continue;
    const body = line.slice(0, 72).trim();
    if (body.startsWith("CAD_MCP_META_BEGIN:")) collecting = true;
    else if (body === "CAD_MCP_META_END") break;
    else if (collecting && body.startsWith("M:")) chunks.push(body.slice(2));
  }
  return chunks.length ? decodeEmbeddedRecords(chunks.join(""), "iges-import") : null;
}

function finishIgesExport(entities: CadEntityLike[], oc: OcctAny | null, isAsync: boolean, ge?: GeometryEngine): string {
  const solids = entities.filter((e) => is3dEntity(e as Entity));
  if (!solids.length) return buildEmptyIges80Col();
  if (!oc) throw occtUnavailableErr("export IGES", "exportIgesContentAsync", isAsync, "refusing to substitute bounding-box wireframes");
  return injectIgesMetadata(occtWriteExchange("iges", oc, solids, ge)!, solids);
}

function finishIgesImport(content: string, oc: OcctAny | null, isAsync: boolean): NewEntity3D[] {
  if (!oc) throw occtUnavailableErr("import external IGES file", "parseIgesContentAsync", isAsync, "refusing to approximate IGES records as a bounding box");
  const solids = occtReadExchange("iges", oc, content);
  if (solids?.length) return solids;
  throw new Error("IGES file contained no importable 3D geometry");
}

function precheckIges(content: string): NewEntity3D[] | null {
  if (!content.trim()) return [];
  if (!isValidIgesFormat(content)) throw new Error("Invalid IGES content: missing required 80-column Global (G) and Terminate (T) sections");
  return extractIgesMetadata(content);
}

export const exportIgesContent = (entities: CadEntityLike[], ge?: GeometryEngine) => finishIgesExport(entities, resolveOcctSync(ge), false, ge);
export const exportIgesContentAsync = async (entities: CadEntityLike[], ge?: GeometryEngine) => finishIgesExport(entities, await resolveOcctAsync(ge), true, ge);
export const parseIgesContent = (content: string, ge?: GeometryEngine): NewEntity3D[] =>
  precheckIges(content) ?? finishIgesImport(content, resolveOcctSync(ge), false);
export const parseIgesContentAsync = async (content: string, ge?: GeometryEngine): Promise<NewEntity3D[]> =>
  precheckIges(content) ?? finishIgesImport(content, await resolveOcctAsync(ge), true);
