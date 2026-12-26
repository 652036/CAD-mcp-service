import { open, stat, type FileHandle } from "node:fs/promises";
import proj4 from "proj4";
import * as shapefile from "shapefile";
import type { Entity2D, ProjectCrs } from "../core/types.js";
import { getConfiguredMaxReadBytes, readFileBounded } from "../utils/boundedRead.js";
import { buildStoreZipAsync } from "../utils/common.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { exportEntitiesToGeoJsonWithReport, parseGeoJsonObjectToEntities } from "./GeoJsonParser.js";

type Proj4DefLike = {
  projName?: string; projStr?: string; datumCode?: string; datumName?: string; ellps?: string;
  long0?: number; lat0?: number; lat1?: number; lat2?: number; lat_ts?: number;
  x0?: number; y0?: number; k0?: number; a?: number; b?: number; rf?: number;
  zone?: number; utmSouth?: boolean; units?: string; to_meter?: number;
};

export type ShapefileExportOptions = {
  crs?: ProjectCrs; folder?: string; types?: { point?: string; polyline?: string; polygon?: string };
};

const geogcsWkt = (name: string, datum: string, sph: string, a: string | number, rf: string | number): string =>
  `GEOGCS["${name}",DATUM["${datum}",SPHEROID["${sph}",${a},${rf}]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]`;

const projcsWkt = (
  name: string, gcs: string, proj: string, params: ReadonlyArray<readonly [string, string | number]>, unit = 'UNIT["Meter",1.0]',
): string => `PROJCS["${name}",${gcs},PROJECTION["${proj}"],${params.map(([k, v]) => `PARAMETER["${k}",${v}]`).join(",")},${unit}]`;

const GCS_SPECS: Record<string, readonly [string, string, string, string, string]> = {
  wgs84: ["GCS_WGS_1984", "D_WGS_1984", "WGS_1984", "6378137.0", "298.257223563"],
  cgcs2000: ["GCS_China_Geodetic_Coordinate_System_2000", "D_China_2000", "CGCS2000", "6378137.0", "298.257222101"],
  nad83: ["NAD83", "D_North_American_1983", "GRS_1980", "6378137.0", "298.257222101"],
  nad27: ["NAD27", "D_North_American_1927", "Clarke_1866", "6378206.4", "294.9786982138982"],
  etrs89: ["ETRS89", "D_ETRS_1989", "GRS_1980", "6378137.0", "298.257222101"],
  osgb36: ["GCS_OSGB_1936", "D_OSGB_1936", "Airy_1830", "6377563.396", "299.3249646"],
  dhdn: ["GCS_Deutsches_Hauptdreiecksnetz", "D_Deutsches_Hauptdreiecksnetz", "Bessel_1841", "6377397.155", "299.1528128"],
  gda94: ["GCS_GDA_1994", "D_GDA_1994", "GRS_1980", "6378137.0", "298.257222101"],
  wgs72: ["GCS_WGS_1972", "D_WGS_1972", "WGS_1972", "6378135.0", "298.26"],
  nzgd49: ["GCS_New_Zealand_1949", "D_New_Zealand_1949", "International_1924", "6378388.0", "297.0"],
  ire65: ["GCS_TM65", "D_TM65", "Airy_Modified", "6377340.189", "299.3249646"],
};
const GCS: Record<string, string> = Object.fromEntries(
  Object.entries(GCS_SPECS).map(([k, [n, d, s, a, rf]]) => [k, geogcsWkt(n, d, s, a, rf)]),
);

const EXACT_EPSG_WKT: Record<string, string> = {
  "EPSG:4326": GCS.wgs84, "EPSG:4490": GCS.cgcs2000, "EPSG:4269": GCS.nad83, "EPSG:4267": GCS.nad27, "EPSG:4258": GCS.etrs89,
  "EPSG:3857": projcsWkt("WGS_1984_Web_Mercator_Auxiliary_Sphere", GCS.wgs84, "Mercator_Auxiliary_Sphere", [
    ["False_Easting", "0.0"], ["False_Northing", "0.0"], ["Central_Meridian", "0.0"], ["Standard_Parallel_1", "0.0"], ["Auxiliary_Sphere_Type", "0.0"],
  ]),
};

const DATUM_ALIAS: Record<string, string> = {
  wgs84: "wgs84", wgs_1984: "wgs84", d_wgs_1984: "wgs84",
  nad83: "nad83", north_american_datum_1983: "nad83", d_north_american_1983: "nad83",
  nad27: "nad27", north_american_datum_1927: "nad27", d_north_american_1927: "nad27",
  etrs89: "etrs89", european_terrestrial_reference_system_1989: "etrs89", d_etrs_1989: "etrs89",
  cgcs2000: "cgcs2000", china_2000: "cgcs2000", d_china_2000: "cgcs2000",
  osgb36: "osgb36", ordnance_survey_great_britain_1936: "osgb36",
  potsdam: "dhdn", dhdn: "dhdn", gda94: "gda94", wgs72: "wgs72", nzgd49: "nzgd49", ire65: "ire65",
};

const SPHEROID_NAMES: Record<string, string> = {
  wgs84: "WGS_1984", grs80: "GRS_1980", clrk66: "Clarke_1866", clrk80: "Clarke_1880", clrk80ign: "Clarke_1880_IGN",
  krass: "Krasovsky_1940", bessel: "Bessel_1841", intl: "International_1924", airy: "Airy_1830",
  mod_airy: "Airy_Modified", wgs72: "WGS_1972", wgs66: "WGS_1966", aust_sa: "Australian", sphere: "Sphere",
};

const sanitizeWktName = (raw: string) => raw.trim().replace(/["\r\n]+/g, "_").replace(/\s+/g, "_") || "Custom";
const radToDeg = (rad: number) => Number(((rad * 180) / Math.PI).toFixed(9));

function resolveZoneEpsgWkt(num: number): string | undefined {
  const gk = (name: string, fe: number, lon0: number) => projcsWkt(name, GCS.cgcs2000, "Gauss_Kruger", [
    ["False_Easting", `${fe}.0`], ["False_Northing", "0.0"], ["Central_Meridian", `${lon0}.0`], ["Scale_Factor", "1.0"], ["Latitude_Of_Origin", "0.0"],
  ]);
  const utm = (prefix: string, gcs: string, zone: number, south = false) =>
    projcsWkt(`${prefix}_UTM_Zone_${zone}${south ? "S" : "N"}`, gcs, "Transverse_Mercator", [
      ["False_Easting", "500000.0"], ["False_Northing", south ? "10000000.0" : "0.0"], ["Central_Meridian", `${zone * 6 - 183}.0`],
      ["Scale_Factor", "0.9996"], ["Latitude_Of_Origin", "0.0"],
    ]);
  if (num >= 4491 && num <= 4554) {
    const is3Deg = num >= 4513, withPrefix = is3Deg ? num <= 4533 : num <= 4501;
    const z = is3Deg ? (withPrefix ? num - 4488 : num - 4509) : (withPrefix ? num - 4478 : num - 4489);
    const cm = is3Deg ? z * 3 : z * 6 - 3;
    const fe = withPrefix ? z * 1_000_000 + 500_000 : 500_000;
    const tag = `${is3Deg ? "3_Degree_" : ""}GK_${withPrefix ? `Zone_${z}` : `CM_${cm}E`}`;
    return gk(`CGCS2000_${tag}`, fe, cm);
  }
  const utmRanges: Array<[number, number, number, string, string, boolean]> = [
    [32601, 32660, 32600, "WGS_1984", GCS.wgs84, false], [32701, 32760, 32700, "WGS_1984", GCS.wgs84, true],
    [26901, 26923, 26900, "NAD_1983", GCS.nad83, false], [26701, 26722, 26700, "NAD_1927", GCS.nad27, false],
    [25828, 25838, 25800, "ETRS_1989", GCS.etrs89, false],
  ];
  for (const [lo, hi, base, pfx, gcs, south] of utmRanges) {
    if (num >= lo && num <= hi) return utm(pfx, gcs, num - base, south);
  }
  return undefined;
}

function parseProjStr(projStr?: string): Map<string, string> | null {
  if (typeof projStr !== "string" || !projStr.trim()) return null;
  const p = new Map<string, string>();
  for (const m of projStr.matchAll(/\+([a-zA-Z0-9_]+)(?:=([^\s]+))?/g)) p.set(m[1].toLowerCase(), m[2] ?? "true");
  return p;
}

function buildLinearUnitWkt(def: Proj4DefLike): string {
  const u = def.units?.trim().toLowerCase(), m = def.to_meter;
  if ((!u || /^(m|met(er|re)s?)$/.test(u)) && (m === undefined || Math.abs(m - 1) < 1e-12)) return 'UNIT["Meter",1.0]';
  if (u === "km" || (m !== undefined && Math.abs(m - 1000) < 1e-9)) return 'UNIT["Kilometer",1000.0]';
  if (u === "ft" || (m !== undefined && Math.abs(m - 0.3048) < 1e-9)) return 'UNIT["Foot",0.3048]';
  if (u === "us-ft" || (m !== undefined && Math.abs(m - 0.3048006096012192) < 1e-9)) return 'UNIT["Foot_US",0.3048006096012192]';
  return typeof m === "number" && Number.isFinite(m) && m > 0 ? `UNIT["${sanitizeWktName(def.units ?? "Custom_Unit")}",${m}]` : 'UNIT["Meter",1.0]';
}

function hasExplicitDatumOrEllipsoid(raw: Proj4DefLike): boolean {
  const p = parseProjStr(raw.projStr);
  if (p) {
    const d = p.get("datum");
    return (d !== undefined && d.toLowerCase() !== "none") || p.has("ellps") || p.has("r") ||
      (p.has("a") && ["rf", "b", "f", "es", "e"].some((k) => p.has(k)));
  }
  const ok = (v?: string) => typeof v === "string" && v.trim() !== "" && v.trim().toLowerCase() !== "none";
  return ok(raw.datumCode) || ok(raw.datumName) || Boolean(raw.ellps?.trim()) ||
    (typeof raw.a === "number" && Number.isFinite(raw.a) && (Number.isFinite(raw.rf) || Number.isFinite(raw.b)));
}

function buildGeogcsFromProjDef(raw: Proj4DefLike, res: Proj4DefLike, code: string, crsName?: string): string {
  const p = parseProjStr(raw.projStr);
  for (const v of [p?.get("datum"), res.datumCode, raw.datumCode, res.datumName, raw.datumName]) {
    const alias = typeof v === "string" ? DATUM_ALIAS[v.trim().toLowerCase().replace(/\s+/g, "_")] : undefined;
    if (alias) return GCS[alias];
  }
  const errHint = "Provide crs.wkt explicitly via set_project_crs.";
  const a = res.a ?? raw.a, b = res.b ?? raw.b;
  let rf = res.rf ?? raw.rf;
  if (typeof a !== "number" || !Number.isFinite(a) || a <= 0) throw new Error(`Cannot determine semi-major axis (a) for CRS "${code}". ${errHint}`);
  if ((typeof rf !== "number" || !Number.isFinite(rf) || rf <= 0) && typeof b === "number" && Number.isFinite(b) && b > 0) {
    rf = Math.abs(a - b) < 1e-12 ? 0.0 : a > b ? Number((a / (a - b)).toFixed(9)) : undefined;
  }
  if (typeof rf !== "number" || !Number.isFinite(rf) || rf < 0) throw new Error(`Cannot determine ellipsoid flattening (rf/b) for CRS "${code}". ${errHint}`);
  const rawEllps = p ? p.get("ellps")?.trim() : (raw.ellps ?? res.ellps)?.trim();
  const sph = rawEllps ? (SPHEROID_NAMES[rawEllps.toLowerCase()] ?? sanitizeWktName(rawEllps)) : rf === 0 ? "Sphere" : "Custom_Spheroid";
  const valid = (v?: string) => (v && !/^(none|unknown)$/i.test(v) ? v : undefined);
  const label = valid(res.datumName) ?? valid(raw.datumName) ?? valid(raw.datumCode);
  const datum = label ? (label.startsWith("D_") ? sanitizeWktName(label) : `D_${sanitizeWktName(label)}`) : `D_Unknown_based_on_${sph}`;
  const gcsName = label ? `GCS_${sanitizeWktName(label)}` : crsName && raw.projName === "longlat" ? sanitizeWktName(crsName) : `GCS_${sph}`;
  return geogcsWkt(gcsName, datum, sph, a, rf);
}

export function buildEsriWktForCrs(crs?: ProjectCrs): string {
  if (crs?.wkt?.trim()) return crs.wkt.trim();
  const rawCode = crs?.code?.trim();
  if (!crs || (!rawCode && !crs.name?.trim() && !crs.units?.trim())) return GCS.wgs84;
  if (!rawCode) throw new Error(`Cannot build ESRI WKT for project CRS "${crs.name ?? "unnamed"}" without an EPSG code or explicit WKT. Provide crs.wkt via set_project_crs.`);
  const norm = /^\d+$/.test(rawCode) ? `EPSG:${rawCode}` : rawCode.toUpperCase().startsWith("EPSG:") ? `EPSG:${rawCode.slice(5).trim()}` : rawCode;
  const upper = norm.toUpperCase();
  if (EXACT_EPSG_WKT[upper]) return EXACT_EPSG_WKT[upper];
  const epsg = /^EPSG:(\d+)$/.exec(upper);
  const zoneWkt = epsg ? resolveZoneEpsgWkt(Number(epsg[1])) : undefined;
  if (zoneWkt) return zoneWkt;

  let matchedKey: string | undefined, rawDef: Proj4DefLike | undefined;
  for (const cand of norm === upper ? [norm] : [norm, upper]) {
    try { const f = proj4.defs(cand) as Proj4DefLike | undefined; if (f && typeof f === "object") { matchedKey = cand; rawDef = f; break; } } catch { /* ignore */ }
  }
  if (!rawDef || !matchedKey) throw new Error(`Unsupported or unregistered CRS "${norm}": cannot construct ESRI WKT for Shapefile .prj. Register a proj4 definition or provide crs.wkt explicitly via set_project_crs.`);
  if (!hasExplicitDatumOrEllipsoid(rawDef)) throw new Error(`CRS "${norm}" has no explicit datum or ellipsoid parameters in proj4 definition; refusing to guess a datum. Provide crs.wkt explicitly via set_project_crs.`);

  let res: Proj4DefLike = rawDef;
  const ProjCtor = (proj4 as unknown as { Proj?: (key: string) => Proj4DefLike }).Proj;
  if (typeof ProjCtor === "function") {
    try { const parsed = ProjCtor(matchedKey); if (parsed && typeof parsed === "object") res = parsed; } catch { /* fallback */ }
  }
  const projName = (res.projName ?? rawDef.projName)?.toLowerCase();
  const gcs = buildGeogcsFromProjDef(rawDef, res, norm, crs.name);
  if (projName === "longlat") return gcs;

  const projcsName = sanitizeWktName(crs.name ?? norm), unit = buildLinearUnitWkt(res);
  const lon0 = res.long0 !== undefined ? radToDeg(res.long0) : 0;
  const lat0 = res.lat0 !== undefined ? radToDeg(res.lat0) : 0;
  const x0 = res.x0 ?? 0, y0 = res.y0 ?? 0;

  if (projName === "tmerc" || projName === "utm") {
    let cm = lon0, fe = x0, fn = y0, k0 = res.k0 ?? 1;
    if (projName === "utm") {
      const z = res.zone ?? rawDef.zone;
      if (res.long0 === undefined && (typeof z !== "number" || !Number.isFinite(z) || z < 1 || z > 60)) throw new Error(`Invalid UTM zone in CRS "${norm}". Provide crs.wkt explicitly via set_project_crs.`);
      cm = res.long0 !== undefined ? radToDeg(res.long0) : z! * 6 - 183;
      fe = res.x0 ?? 500000; fn = res.y0 ?? (res.utmSouth || rawDef.utmSouth ? 10000000 : 0); k0 = res.k0 ?? 0.9996;
    }
    return projcsWkt(projcsName, gcs, "Transverse_Mercator", [["False_Easting", fe], ["False_Northing", fn], ["Central_Meridian", cm], ["Scale_Factor", k0], ["Latitude_Of_Origin", lat0]], unit);
  }
  if (projName === "merc") {
    const latTs = res.lat_ts !== undefined ? radToDeg(res.lat_ts) : 0, k0 = res.k0 ?? 1;
    return latTs === 0 && k0 !== 1
      ? projcsWkt(projcsName, gcs, "Mercator_1SP", [["False_Easting", x0], ["False_Northing", y0], ["Central_Meridian", lon0], ["Scale_Factor", k0]], unit)
      : projcsWkt(projcsName, gcs, "Mercator", [["False_Easting", x0], ["False_Northing", y0], ["Central_Meridian", lon0], ["Standard_Parallel_1", latTs]], unit);
  }
  if (projName === "lcc" || projName === "aea") {
    const lat1 = res.lat1 !== undefined ? radToDeg(res.lat1) : projName === "lcc" ? lat0 : 0;
    const lat2 = res.lat2 !== undefined ? radToDeg(res.lat2) : projName === "lcc" ? lat1 : 0;
    return projcsWkt(projcsName, gcs, projName === "lcc" ? "Lambert_Conformal_Conic" : "Albers", [["False_Easting", x0], ["False_Northing", y0], ["Central_Meridian", lon0], ["Standard_Parallel_1", lat1], ["Standard_Parallel_2", lat2], ["Latitude_Of_Origin", lat0]], unit);
  }
  throw new Error(`Cannot losslessly construct ESRI WKT for CRS "${norm}" with projection "${projName ?? "unknown"}". Provide crs.wkt explicitly via set_project_crs.`);
}

function isMissingFile(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

async function resolveOptionalSidecar(candidate: string): Promise<string | undefined> {
  try {
    return await resolveAllowedReadPath(candidate);
  } catch (err) {
    if (!isMissingFile(err)) throw err;
    return undefined;
  }
}

async function openRegularReadFile(safePath: string): Promise<FileHandle> {
  if (!(await stat(safePath)).isFile()) {
    throw new Error("Expected a regular Shapefile input file.");
  }
  return open(safePath, "r");
}

async function detectShapefileEncoding(logicalBase: string): Promise<string> {
  for (const candidate of [`${logicalBase}.cpg`, `${logicalBase}.CPG`]) {
    const safePath = await resolveOptionalSidecar(candidate);
    if (!safePath) continue;
    const file = await openRegularReadFile(safePath);
    let raw: string;
    try {
      const bytes = Buffer.alloc(1025);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 1024) throw new Error("Shapefile encoding sidecar is too large.");
      raw = bytes.toString("utf8", 0, bytesRead).trim();
    } finally {
      await file.close();
    }
    if (!raw) continue;
    const c = raw.toLowerCase().replace(/^cp/, "windows-");
    if (/^(utf-?8|65001)$/.test(c)) return "utf-8";
    if (/^(gbk|gb2312|windows-936|936)$/.test(c)) return "gbk";
    if (c === "gb18030") return "gb18030";
    try { new TextDecoder(raw); return raw; } catch { return "utf-8"; }
  }
  return "utf-8";
}

export async function parseShapefileToEntities(paths: {
  shpPath: string; dbfPath?: string; encoding?: string;
}): Promise<ReturnType<typeof parseGeoJsonObjectToEntities>> {
  const shpCandidate = /\.shp$/i.test(paths.shpPath) ? paths.shpPath : `${paths.shpPath}.shp`;
  const explicitDbf = paths.dbfPath
    ? (/\.dbf$/i.test(paths.dbfPath) ? paths.dbfPath : `${paths.dbfPath}.dbf`)
    : undefined;
  if (shpCandidate !== paths.shpPath) {
    await resolveAllowedReadPath(paths.shpPath, { allowMissing: true });
  }
  if (paths.dbfPath && explicitDbf !== paths.dbfPath) {
    await resolveAllowedReadPath(paths.dbfPath, { allowMissing: true });
  }
  const shpBase = shpCandidate.replace(/\.shp$/i, "");
  const safeShp = await resolveAllowedReadPath(shpCandidate);
  const safeDbf = explicitDbf
    ? await resolveAllowedReadPath(explicitDbf)
    : await resolveOptionalSidecar(`${shpBase}.dbf`);
  const encodingBase = explicitDbf ? explicitDbf.replace(/\.dbf$/i, "") : shpBase;
  const encoding = paths.encoding ?? (await detectShapefileEncoding(encodingBase));
  const maxBytes = getConfiguredMaxReadBytes();
  const shpBuffer = await readFileBounded(safeShp, {
    maxBytes,
    label: "Shapefile (.shp)",
  });
  let dbfBuffer: Buffer | null = null;
  if (safeDbf) {
    const remainingBytes = maxBytes - shpBuffer.byteLength;
    if (remainingBytes <= 0) {
      throw new Error(
        `Shapefile (.shp + .dbf) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
      );
    }
    try {
      dbfBuffer = await readFileBounded(safeDbf, {
        maxBytes: remainingBytes,
        label: "Shapefile (.dbf)",
      });
    } catch (err) {
      if (err instanceof Error && /exceeds maximum allowed read limit/i.test(err.message)) {
        throw new Error(
          `Shapefile (.shp + .dbf) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
        );
      }
      throw err;
    }
  }
  // Passing in-memory bounded Buffers (Uint8Array) keeps total bytes within
  // CAD_MCP_MAX_READ_BYTES and prevents the library from appending suffixes or
  // looking up an unvalidated DBF sidecar on its own.
  const collection = (await shapefile.read(shpBuffer, dbfBuffer, { encoding })) as {
    type: string; features?: Array<{ properties?: Record<string, unknown> | null }>;
  };
  for (const f of collection.features ?? []) {
    const props = f.properties;
    if (!props || typeof props !== "object") continue;
    for (const k of Object.keys(props)) {
      const low = k.toLowerCase();
      if (low === "elevation" && k !== "elevation" && !("elevation" in props)) props.elevation = props[k];
      else if (low === "elevatio" && !("elevation" in props)) { props.elevation = props[k]; delete props[k]; }
    }
  }
  return parseGeoJsonObjectToEntities(collection as unknown as Parameters<typeof parseGeoJsonObjectToEntities>[0], { source: "shapefile" });
}

function buildUtf8Dbf(rows: Array<Record<string, unknown>>): Uint8Array {
  const keys: string[] = [], keySet = new Set<string>(), used = new Set<string>();
  for (const row of rows) for (const [k, v] of Object.entries(row)) {
    if (v != null && typeof v !== "object" && !keySet.has(k)) { keySet.add(k); keys.push(k); }
  }
  const fields = keys.map((sourceKey) => {
    let allBool = true, allNum = true, hasFloat = false, maxBytes = 1;
    for (const row of rows) {
      const val = row[sourceKey];
      if (val == null) continue;
      if (typeof val !== "boolean") allBool = false;
      if (typeof val !== "number" || !Number.isFinite(val)) allNum = false;
      else if (!Number.isInteger(val)) hasFloat = true;
      maxBytes = Math.max(maxBytes, Buffer.byteLength(String(val), "utf8"));
    }
    const base = sourceKey.replace(/[^\x20-\x7E]/g, "_").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 10) || "FIELD";
    let dbfName = base, n = 1;
    while (used.has(dbfName.toUpperCase())) { const sfx = String(n++); dbfName = `${base.slice(0, Math.max(1, 10 - sfx.length))}${sfx}`; }
    used.add(dbfName.toUpperCase());
    return allBool ? { sourceKey, dbfName, type: "L" as const, size: 1, decimals: 0 }
      : allNum ? { sourceKey, dbfName, type: "N" as const, size: 18, decimals: hasFloat ? 6 : 0 }
      : { sourceKey, dbfName, type: "C" as const, size: Math.min(254, Math.max(1, maxBytes)), decimals: 0 };
  });
  if (!fields.length) fields.push({ sourceKey: "__fid__", dbfName: "FID", type: "N", size: 10, decimals: 0 });

  const headerLen = 32 + fields.length * 32 + 1, recordLen = 1 + fields.reduce((s, f) => s + f.size, 0);
  const out = Buffer.alloc(headerLen + rows.length * recordLen + 1, 0), now = new Date();
  out.set([0x03, Math.max(0, now.getFullYear() - 1900) & 0xff, now.getMonth() + 1, now.getDate()], 0);
  out.writeUInt32LE(rows.length, 4); out.writeUInt16LE(headerLen, 8); out.writeUInt16LE(recordLen, 10);
  fields.forEach((f, i) => {
    const off = 32 + i * 32;
    Buffer.from(f.dbfName, "ascii").subarray(0, 10).copy(out, off);
    out[off + 11] = f.type.charCodeAt(0); out[off + 16] = f.size; out[off + 17] = f.decimals;
  });
  out[headerLen - 1] = 0x0d;

  let offset = headerLen;
  rows.forEach((row, rIdx) => {
    out[offset++] = 0x20;
    for (const f of fields) {
      const val = f.sourceKey === "__fid__" ? rIdx + 1 : row[f.sourceKey];
      if (f.type === "L") out[offset] = val === true ? 0x54 : val === false ? 0x46 : 0x3f;
      else {
        out.fill(0x20, offset, offset + f.size);
        if (f.type === "N" && typeof val === "number" && Number.isFinite(val)) {
          let fmt = f.decimals > 0 ? val.toFixed(f.decimals) : String(Math.round(val));
          if (fmt.length > f.size) fmt = val.toPrecision(Math.max(1, f.size - 6)).slice(0, f.size);
          const bytes = Buffer.from(fmt, "ascii");
          bytes.copy(out, offset + (f.size - bytes.length));
        } else if (f.type === "C" && val != null) {
          const buf = Buffer.from(String(val), "utf8");
          let end = Math.min(buf.byteLength, f.size);
          if (end < buf.byteLength) while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
          buf.subarray(0, end).copy(out, offset);
        }
      }
      offset += f.size;
    }
  });
  out[offset] = 0x1a;
  return new Uint8Array(out);
}

function orientShapefilePolygonRings(rings: number[][][]): number[][][] {
  return rings.map((ring, idx) => {
    let area = 0;
    for (let i = 0; i < ring.length - 1; i++) area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    return (idx === 0 && area > 0) || (idx > 0 && area < 0) ? [...ring].reverse() : ring;
  });
}

const SHP_HEADER_BYTES = 100;
const SHP_FILE_CODE = 9994;
const SHP_VERSION = 1000;
const SHP_TYPE_CODES: Record<"POINT" | "POLYLINE" | "POLYGON", number> = {
  POINT: 1,
  POLYLINE: 3,
  POLYGON: 5,
};

function writeShpHeader(
  view: DataView,
  byteLength: number,
  shapeType: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): void {
  view.setInt32(0, SHP_FILE_CODE, false); // File code (BE)
  view.setInt32(24, byteLength / 2, false); // File length in 16-bit words (BE)
  view.setInt32(28, SHP_VERSION, true); // Version (LE)
  view.setInt32(32, shapeType, true); // Shape type (LE)
  view.setFloat64(36, minX, true); // Xmin (LE)
  view.setFloat64(44, minY, true); // Ymin (LE)
  view.setFloat64(52, maxX, true); // Xmax (LE)
  view.setFloat64(60, maxY, true); // Ymax (LE)
}

export function writeShpShx(
  geomType: "POINT" | "POLYLINE" | "POLYGON",
  geoms: readonly unknown[],
): { shp: Uint8Array; shx: Uint8Array } {
  const n = geoms.length;
  const shapeType = SHP_TYPE_CODES[geomType];
  const shxBytes = SHP_HEADER_BYTES + n * 8;

  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  let hasGlobalCoords = false;

  if (geomType === "POINT") {
    const contentBytes = 20; // shapeType (4) + x (8) + y (8)
    const contentWords = contentBytes / 2;
    const shpBytes = SHP_HEADER_BYTES + n * (8 + contentBytes);

    for (let i = 0; i < n; i++) {
      const pt = geoms[i] as number[] | undefined;
      if (Array.isArray(pt) && pt.length >= 2) {
        const x = pt[0];
        const y = pt[1];
        if (Number.isFinite(x) && Number.isFinite(y)) {
          if (x < gMinX) gMinX = x;
          if (y < gMinY) gMinY = y;
          if (x > gMaxX) gMaxX = x;
          if (y > gMaxY) gMaxY = y;
          hasGlobalCoords = true;
        }
      }
    }

    if (!hasGlobalCoords) {
      gMinX = 0;
      gMinY = 0;
      gMaxX = 0;
      gMaxY = 0;
    }

    const shpBuf = new ArrayBuffer(shpBytes);
    const shxBuf = new ArrayBuffer(shxBytes);
    const shpView = new DataView(shpBuf);
    const shxView = new DataView(shxBuf);

    writeShpHeader(shpView, shpBytes, shapeType, gMinX, gMinY, gMaxX, gMaxY);
    writeShpHeader(shxView, shxBytes, shapeType, gMinX, gMinY, gMaxX, gMaxY);

    let shpOffset = SHP_HEADER_BYTES;
    let shxOffset = SHP_HEADER_BYTES;
    for (let i = 0; i < n; i++) {
      const pt = geoms[i] as number[] | undefined;
      const x = Array.isArray(pt) && typeof pt[0] === "number" && Number.isFinite(pt[0]) ? pt[0] : 0;
      const y = Array.isArray(pt) && typeof pt[1] === "number" && Number.isFinite(pt[1]) ? pt[1] : 0;

      shxView.setInt32(shxOffset, shpOffset / 2, false);
      shxView.setInt32(shxOffset + 4, contentWords, false);
      shxOffset += 8;

      shpView.setInt32(shpOffset, i + 1, false);
      shpView.setInt32(shpOffset + 4, contentWords, false);
      shpView.setInt32(shpOffset + 8, shapeType, true);
      shpView.setFloat64(shpOffset + 12, x, true);
      shpView.setFloat64(shpOffset + 20, y, true);
      shpOffset += 28;
    }

    return { shp: new Uint8Array(shpBuf), shx: new Uint8Array(shxBuf) };
  }

  // POLYLINE (3) or POLYGON (5)
  const featureBboxes = new Float64Array(n * 4);
  const featureNumParts = new Int32Array(n);
  const featureNumPoints = new Int32Array(n);
  let shpBytes = SHP_HEADER_BYTES;

  // Pass 1: linear O(N * v) count of parts/points, per-feature bboxes, global bbox, and exact byte length.
  for (let i = 0; i < n; i++) {
    const parts = geoms[i] as number[][][] | undefined;
    let numParts = 0;
    let numPoints = 0;
    let fMinX = Infinity;
    let fMinY = Infinity;
    let fMaxX = -Infinity;
    let fMaxY = -Infinity;

    if (Array.isArray(parts)) {
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p];
        if (!Array.isArray(part) || part.length === 0) continue;
        numParts++;
        numPoints += part.length;
        for (let k = 0; k < part.length; k++) {
          const pt = part[k];
          const x = pt[0];
          const y = pt[1];
          if (x < fMinX) fMinX = x;
          if (y < fMinY) fMinY = y;
          if (x > fMaxX) fMaxX = x;
          if (y > fMaxY) fMaxY = y;
        }
      }
    }

    const bOff = i * 4;
    if (numPoints > 0 && Number.isFinite(fMinX) && Number.isFinite(fMinY) && Number.isFinite(fMaxX) && Number.isFinite(fMaxY)) {
      featureBboxes[bOff] = fMinX;
      featureBboxes[bOff + 1] = fMinY;
      featureBboxes[bOff + 2] = fMaxX;
      featureBboxes[bOff + 3] = fMaxY;
      if (fMinX < gMinX) gMinX = fMinX;
      if (fMinY < gMinY) gMinY = fMinY;
      if (fMaxX > gMaxX) gMaxX = fMaxX;
      if (fMaxY > gMaxY) gMaxY = fMaxY;
      hasGlobalCoords = true;
    }

    featureNumParts[i] = numParts;
    featureNumPoints[i] = numPoints;
    // Record header (8) + shapeType (4) + bbox (32) + numParts (4) + numPoints (4) + parts (4*P) + points (16*V)
    shpBytes += 52 + 4 * numParts + 16 * numPoints;
  }

  if (!hasGlobalCoords) {
    gMinX = 0;
    gMinY = 0;
    gMaxX = 0;
    gMaxY = 0;
  }

  const shpBuf = new ArrayBuffer(shpBytes);
  const shxBuf = new ArrayBuffer(shxBytes);
  const shpView = new DataView(shpBuf);
  const shxView = new DataView(shxBuf);

  writeShpHeader(shpView, shpBytes, shapeType, gMinX, gMinY, gMaxX, gMaxY);
  writeShpHeader(shxView, shxBytes, shapeType, gMinX, gMinY, gMaxX, gMaxY);

  // Pass 2: single linear O(N * v) write pass with O(P) running-counter part offsets.
  let shpOffset = SHP_HEADER_BYTES;
  let shxOffset = SHP_HEADER_BYTES;
  for (let i = 0; i < n; i++) {
    const numParts = featureNumParts[i];
    const numPoints = featureNumPoints[i];
    const contentBytes = 44 + 4 * numParts + 16 * numPoints;
    const contentWords = contentBytes / 2;

    shxView.setInt32(shxOffset, shpOffset / 2, false);
    shxView.setInt32(shxOffset + 4, contentWords, false);
    shxOffset += 8;

    shpView.setInt32(shpOffset, i + 1, false);
    shpView.setInt32(shpOffset + 4, contentWords, false);

    const pos = shpOffset + 8;
    const bOff = i * 4;
    shpView.setInt32(pos, shapeType, true);
    shpView.setFloat64(pos + 4, featureBboxes[bOff], true);
    shpView.setFloat64(pos + 12, featureBboxes[bOff + 1], true);
    shpView.setFloat64(pos + 20, featureBboxes[bOff + 2], true);
    shpView.setFloat64(pos + 28, featureBboxes[bOff + 3], true);
    shpView.setInt32(pos + 36, numParts, true);
    shpView.setInt32(pos + 40, numPoints, true);

    let partPos = pos + 44;
    let ptPos = partPos + 4 * numParts;
    if (numParts > 0) {
      const parts = geoms[i] as number[][][];
      let runningPointOffset = 0;
      for (let p = 0; p < parts.length; p++) {
        const part = parts[p];
        if (!Array.isArray(part) || part.length === 0) continue;
        shpView.setInt32(partPos, runningPointOffset, true);
        partPos += 4;
        runningPointOffset += part.length;
        for (let k = 0; k < part.length; k++) {
          const pt = part[k];
          shpView.setFloat64(ptPos, pt[0], true);
          shpView.setFloat64(ptPos + 8, pt[1], true);
          ptPos += 16;
        }
      }
    }

    shpOffset += 8 + contentBytes;
  }

  return { shp: new Uint8Array(shpBuf), shx: new Uint8Array(shxBuf) };
}

export interface ShapefileZipExportReport {
  zip: Buffer;
  exportedIds: string[];
  skippedIds: string[];
}

export async function exportEntitiesToShapefileZipWithReport(
  entities: readonly Entity2D[],
  options: ShapefileExportOptions = {},
): Promise<ShapefileZipExportReport> {
  const { featureCollection, exportedIds, skippedIds } = exportEntitiesToGeoJsonWithReport(entities);
  const folder = (options.folder ?? "cad-mcp-shapefile").replace(/\/+$/, "");
  const prjBytes = Buffer.from(buildEsriWktForCrs(options.crs), "utf8");
  const cpgBytes = Buffer.from("UTF-8", "utf8");
  const zipEntries: Array<{ name: string; data: Uint8Array | Buffer }> = [];
  const specs = [
    { name: options.types?.point ?? "points", geomType: "POINT" as const, ft: "Point", get: (g: unknown) => (g as { coordinates: number[] }).coordinates },
    { name: options.types?.polyline ?? "lines", geomType: "POLYLINE" as const, ft: "LineString", get: (g: unknown) => [(g as { coordinates: number[][] }).coordinates] },
    { name: options.types?.polygon ?? "polygons", geomType: "POLYGON" as const, ft: "Polygon", get: (g: unknown) => orientShapefilePolygonRings((g as { coordinates: number[][][] }).coordinates) },
  ];
  for (const { name, geomType, ft, get } of specs) {
    const feats = featureCollection.features.filter((f) => f.geometry?.type === ft);
    if (!feats.length) continue;
    const rows = feats.map((f) => ({ ...(f.properties ?? {}) }));
    const { shp, shx } = writeShpShx(geomType, feats.map((f) => get(f.geometry)));
    const pfx = folder ? `${folder}/${name}` : name;
    zipEntries.push({ name: `${pfx}.shp`, data: shp }, { name: `${pfx}.shx`, data: shx }, { name: `${pfx}.dbf`, data: buildUtf8Dbf(rows) }, { name: `${pfx}.prj`, data: prjBytes }, { name: `${pfx}.cpg`, data: cpgBytes });
  }
  return { zip: await buildStoreZipAsync(zipEntries), exportedIds, skippedIds };
}

export async function exportEntitiesToShapefileZip(entities: readonly Entity2D[], options: ShapefileExportOptions = {}): Promise<Uint8Array> {
  return new Uint8Array((await exportEntitiesToShapefileZipWithReport(entities, options)).zip);
}
