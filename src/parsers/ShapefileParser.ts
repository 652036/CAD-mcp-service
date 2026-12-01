import { readFile } from "node:fs/promises";
import proj4 from "proj4";
import * as shapefile from "shapefile";
import shpwrite from "shp-write";
import type { Entity2D, ProjectCrs } from "../core/types.js";
import {
  exportEntitiesToGeoJsonWithReport,
  parseGeoJsonObjectToEntities,
} from "./GeoJsonParser.js";

const WGS84_WKT =
  'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

const CGCS2000_GEOGCS_WKT =
  'GEOGCS["GCS_China_Geodetic_Coordinate_System_2000",DATUM["D_China_2000",SPHEROID["CGCS2000",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

const NAD83_GEOGCS_WKT =
  'GEOGCS["NAD83",DATUM["D_North_American_1983",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

const NAD27_GEOGCS_WKT =
  'GEOGCS["NAD27",DATUM["D_North_American_1927",SPHEROID["Clarke_1866",6378206.4,294.9786982138982]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

const ETRS89_GEOGCS_WKT =
  'GEOGCS["ETRS89",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

const WEB_MERCATOR_WKT =
  'PROJCS["WGS_1984_Web_Mercator_Auxiliary_Sphere",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Mercator_Auxiliary_Sphere"],PARAMETER["False_Easting",0.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",0.0],PARAMETER["Standard_Parallel_1",0.0],PARAMETER["Auxiliary_Sphere_Type",0.0],UNIT["Meter",1.0]]';

type Proj4DefLike = {
  projName?: string;
  projStr?: string;
  datumCode?: string;
  datumName?: string;
  ellps?: string;
  long0?: number;
  lat0?: number;
  lat1?: number;
  lat2?: number;
  lat_ts?: number;
  x0?: number;
  y0?: number;
  k0?: number;
  a?: number;
  b?: number;
  rf?: number;
  zone?: number;
  utmSouth?: boolean;
  units?: string;
  to_meter?: number;
};

const KNOWN_DATUM_GEOGCS: Record<string, string> = {
  wgs84: WGS84_WKT,
  wgs_1984: WGS84_WKT,
  d_wgs_1984: WGS84_WKT,
  nad83: NAD83_GEOGCS_WKT,
  north_american_datum_1983: NAD83_GEOGCS_WKT,
  d_north_american_1983: NAD83_GEOGCS_WKT,
  nad27: NAD27_GEOGCS_WKT,
  north_american_datum_1927: NAD27_GEOGCS_WKT,
  d_north_american_1927: NAD27_GEOGCS_WKT,
  etrs89: ETRS89_GEOGCS_WKT,
  european_terrestrial_reference_system_1989: ETRS89_GEOGCS_WKT,
  d_etrs_1989: ETRS89_GEOGCS_WKT,
  cgcs2000: CGCS2000_GEOGCS_WKT,
  china_2000: CGCS2000_GEOGCS_WKT,
  d_china_2000: CGCS2000_GEOGCS_WKT,
  osgb36:
    'GEOGCS["GCS_OSGB_1936",DATUM["D_OSGB_1936",SPHEROID["Airy_1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  ordnance_survey_great_britain_1936:
    'GEOGCS["GCS_OSGB_1936",DATUM["D_OSGB_1936",SPHEROID["Airy_1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  potsdam:
    'GEOGCS["GCS_Deutsches_Hauptdreiecksnetz",DATUM["D_Deutsches_Hauptdreiecksnetz",SPHEROID["Bessel_1841",6377397.155,299.1528128]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  dhdn:
    'GEOGCS["GCS_Deutsches_Hauptdreiecksnetz",DATUM["D_Deutsches_Hauptdreiecksnetz",SPHEROID["Bessel_1841",6377397.155,299.1528128]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  gda94:
    'GEOGCS["GCS_GDA_1994",DATUM["D_GDA_1994",SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  wgs72:
    'GEOGCS["GCS_WGS_1972",DATUM["D_WGS_1972",SPHEROID["WGS_1972",6378135.0,298.26]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  nzgd49:
    'GEOGCS["GCS_New_Zealand_1949",DATUM["D_New_Zealand_1949",SPHEROID["International_1924",6378388.0,297.0]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
  ire65:
    'GEOGCS["GCS_TM65",DATUM["D_TM65",SPHEROID["Airy_Modified",6377340.189,299.3249646]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]',
};

const KNOWN_SPHEROID_NAMES: Record<string, string> = {
  wgs84: "WGS_1984",
  grs80: "GRS_1980",
  clrk66: "Clarke_1866",
  clrk80: "Clarke_1880",
  clrk80ign: "Clarke_1880_IGN",
  krass: "Krasovsky_1940",
  bessel: "Bessel_1841",
  intl: "International_1924",
  airy: "Airy_1830",
  mod_airy: "Airy_Modified",
  wgs72: "WGS_1972",
  wgs66: "WGS_1966",
  aust_sa: "Australian",
  sphere: "Sphere",
};

function sanitizeWktName(raw: string): string {
  return raw.trim().replace(/["\r\n]+/g, "_").replace(/\s+/g, "_") || "Custom";
}

function radToDeg(rad: number): number {
  return Number(((rad * 180) / Math.PI).toFixed(9));
}

function buildLinearUnitWkt(def: Proj4DefLike): string {
  const unit = def.units?.trim().toLowerCase();
  const toMeter = def.to_meter;
  if (!unit || unit === "m" || unit === "meter" || unit === "meters" || unit === "metre" || unit === "metres") {
    if (toMeter === undefined || Math.abs(toMeter - 1) < 1e-12) {
      return 'UNIT["Meter",1.0]';
    }
  }
  if (unit === "km" || (toMeter !== undefined && Math.abs(toMeter - 1000) < 1e-9)) {
    return 'UNIT["Kilometer",1000.0]';
  }
  if (unit === "ft" || (toMeter !== undefined && Math.abs(toMeter - 0.3048) < 1e-9)) {
    return 'UNIT["Foot",0.3048]';
  }
  if (unit === "us-ft" || (toMeter !== undefined && Math.abs(toMeter - 0.3048006096012192) < 1e-9)) {
    return 'UNIT["Foot_US",0.3048006096012192]';
  }
  if (typeof toMeter === "number" && Number.isFinite(toMeter) && toMeter > 0) {
    return `UNIT["${sanitizeWktName(def.units ?? "Custom_Unit")}",${toMeter}]`;
  }
  return 'UNIT["Meter",1.0]';
}

function parseProjStrParams(projStr?: string): Map<string, string> | null {
  if (typeof projStr !== "string" || projStr.trim() === "") {
    return null;
  }
  const params = new Map<string, string>();
  const regex = /\+([a-zA-Z0-9_]+)(?:=([^\s]+))?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(projStr)) !== null) {
    params.set(match[1].toLowerCase(), match[2] ?? "true");
  }
  return params;
}

function buildGeogcsWktFromProjDef(
  rawDef: Proj4DefLike,
  resolved: Proj4DefLike,
  code: string,
  crsName?: string,
): string {
  const projParams = parseProjStrParams(rawDef.projStr);
  const datumKeys = [
    projParams?.get("datum"),
    resolved.datumCode,
    rawDef.datumCode,
    resolved.datumName,
    rawDef.datumName,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim().toLowerCase().replace(/\s+/g, "_"));

  for (const key of datumKeys) {
    if (key in KNOWN_DATUM_GEOGCS) {
      return KNOWN_DATUM_GEOGCS[key];
    }
  }

  const a = resolved.a ?? rawDef.a;
  const b = resolved.b ?? rawDef.b;
  let rf = resolved.rf ?? rawDef.rf;
  if (typeof a !== "number" || !Number.isFinite(a) || a <= 0) {
    throw new Error(
      `Cannot determine semi-major axis (a) for CRS "${code}". Provide crs.wkt explicitly via set_project_crs.`,
    );
  }
  if (typeof rf !== "number" || !Number.isFinite(rf) || rf <= 0) {
    if (typeof b === "number" && Number.isFinite(b) && b > 0) {
      if (Math.abs(a - b) < 1e-12) {
        rf = 0.0;
      } else if (a > b) {
        rf = Number((a / (a - b)).toFixed(9));
      }
    }
  }
  if (typeof rf !== "number" || !Number.isFinite(rf) || rf < 0) {
    throw new Error(
      `Cannot determine ellipsoid flattening (rf/b) for CRS "${code}". Provide crs.wkt explicitly via set_project_crs.`,
    );
  }

  // Only use ellps if explicitly declared in projStr (proj4.Proj mutates ellps to 'wgs84' as a fallback)
  const rawEllps = projParams
    ? projParams.get("ellps")?.trim()
    : (rawDef.ellps ?? resolved.ellps)?.trim();
  const spheroidName = rawEllps
    ? KNOWN_SPHEROID_NAMES[rawEllps.toLowerCase()] ?? sanitizeWktName(rawEllps)
    : rf === 0
      ? "Sphere"
      : "Custom_Spheroid";

  const rawDatumLabel =
    (resolved.datumName &&
    resolved.datumName.toLowerCase() !== "none" &&
    resolved.datumName.toLowerCase() !== "unknown"
      ? resolved.datumName
      : undefined) ??
    (rawDef.datumName &&
    rawDef.datumName.toLowerCase() !== "none" &&
    rawDef.datumName.toLowerCase() !== "unknown"
      ? rawDef.datumName
      : undefined) ??
    (rawDef.datumCode && rawDef.datumCode.toLowerCase() !== "none"
      ? rawDef.datumCode
      : undefined);

  const datumWktName = rawDatumLabel
    ? rawDatumLabel.startsWith("D_")
      ? sanitizeWktName(rawDatumLabel)
      : `D_${sanitizeWktName(rawDatumLabel)}`
    : `D_Unknown_based_on_${spheroidName}`;

  const geogcsName = rawDatumLabel
    ? `GCS_${sanitizeWktName(rawDatumLabel)}`
    : crsName && rawDef.projName === "longlat"
      ? sanitizeWktName(crsName)
      : `GCS_${spheroidName}`;

  return `GEOGCS["${geogcsName}",DATUM["${datumWktName}",SPHEROID["${spheroidName}",${a},${rf}]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]`;
}

function hasExplicitDatumOrEllipsoid(rawDef: Proj4DefLike): boolean {
  const projParams = parseProjStrParams(rawDef.projStr);
  if (projParams) {
    const datum = projParams.get("datum");
    const hasDatum = datum !== undefined && datum.toLowerCase() !== "none";
    const hasEllps = projParams.has("ellps");
    const hasRadius = projParams.has("r");
    const hasSemiAxes =
      projParams.has("a") &&
      (projParams.has("rf") ||
        projParams.has("b") ||
        projParams.has("f") ||
        projParams.has("es") ||
        projParams.has("e"));
    return hasDatum || hasEllps || hasRadius || hasSemiAxes;
  }
  const hasDatumCode =
    typeof rawDef.datumCode === "string" &&
    rawDef.datumCode.trim() !== "" &&
    rawDef.datumCode.trim().toLowerCase() !== "none";
  const hasDatumName =
    typeof rawDef.datumName === "string" &&
    rawDef.datumName.trim() !== "" &&
    rawDef.datumName.trim().toLowerCase() !== "none";
  const hasEllps =
    typeof rawDef.ellps === "string" && rawDef.ellps.trim() !== "";
  const hasSemiAxes =
    typeof rawDef.a === "number" &&
    Number.isFinite(rawDef.a) &&
    ((typeof rawDef.rf === "number" && Number.isFinite(rawDef.rf)) ||
      (typeof rawDef.b === "number" && Number.isFinite(rawDef.b)));
  return hasDatumCode || hasDatumName || hasEllps || hasSemiAxes;
}

export function buildEsriWktForCrs(crs?: ProjectCrs): string {
  if (crs?.wkt && crs.wkt.trim() !== "") {
    return crs.wkt.trim();
  }
  const rawCode = crs?.code?.trim();
  if (!crs || (!rawCode && !crs.name?.trim() && !crs.units?.trim())) {
    return WGS84_WKT;
  }
  if (!rawCode) {
    throw new Error(
      `Cannot build ESRI WKT for project CRS "${crs.name ?? "unnamed"}" without an EPSG code or explicit WKT. Provide crs.wkt via set_project_crs.`,
    );
  }
  const normalized = /^\d+$/.test(rawCode)
    ? `EPSG:${rawCode}`
    : rawCode.toUpperCase().startsWith("EPSG:")
      ? `EPSG:${rawCode.slice(5).trim()}`
      : rawCode;

  const upperCode = normalized.toUpperCase();
  if (upperCode === "EPSG:4326") {
    return WGS84_WKT;
  }
  if (upperCode === "EPSG:4490") {
    return CGCS2000_GEOGCS_WKT;
  }
  if (upperCode === "EPSG:4269") {
    return NAD83_GEOGCS_WKT;
  }
  if (upperCode === "EPSG:4267") {
    return NAD27_GEOGCS_WKT;
  }
  if (upperCode === "EPSG:4258") {
    return ETRS89_GEOGCS_WKT;
  }
  if (upperCode === "EPSG:3857") {
    return WEB_MERCATOR_WKT;
  }

  const epsgMatch = /^EPSG:(\d+)$/.exec(upperCode);
  if (epsgMatch) {
    const num = Number(epsgMatch[1]);
    if (num >= 4513 && num <= 4533) {
      const zone = num - 4513 + 25;
      const lon0 = zone * 3;
      const falseEasting = zone * 1_000_000 + 500_000;
      return `PROJCS["CGCS2000_3_Degree_GK_Zone_${zone}",${CGCS2000_GEOGCS_WKT},PROJECTION["Gauss_Kruger"],PARAMETER["False_Easting",${falseEasting}.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",1.0],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
    if (num >= 4534 && num <= 4554) {
      const zone = num - 4534 + 25;
      const lon0 = zone * 3;
      return `PROJCS["CGCS2000_3_Degree_GK_CM_${lon0}E",${CGCS2000_GEOGCS_WKT},PROJECTION["Gauss_Kruger"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",1.0],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
    if (num >= 32601 && num <= 32660) {
      const zone = num - 32600;
      const lon0 = zone * 6 - 183;
      return `PROJCS["WGS_1984_UTM_Zone_${zone}N",${WGS84_WKT},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
    if (num >= 32701 && num <= 32760) {
      const zone = num - 32700;
      const lon0 = zone * 6 - 183;
      return `PROJCS["WGS_1984_UTM_Zone_${zone}S",${WGS84_WKT},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",10000000.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
    if (num >= 26901 && num <= 26923) {
      const zone = num - 26900;
      const lon0 = zone * 6 - 183;
      return `PROJCS["NAD_1983_UTM_Zone_${zone}N",${NAD83_GEOGCS_WKT},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
    if (num >= 26701 && num <= 26722) {
      const zone = num - 26700;
      const lon0 = zone * 6 - 183;
      return `PROJCS["NAD_1927_UTM_Zone_${zone}N",${NAD27_GEOGCS_WKT},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
    if (num >= 25828 && num <= 25838) {
      const zone = num - 25800;
      const lon0 = zone * 6 - 183;
      return `PROJCS["ETRS_1989_UTM_Zone_${zone}N",${ETRS89_GEOGCS_WKT},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",0.0],PARAMETER["Central_Meridian",${lon0}.0],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
    }
  }

  // Try proj4 registered definition for custom CRSes
  let matchedKey: string | undefined;
  let rawDef: Proj4DefLike | undefined;
  for (const candidate of normalized === upperCode ? [normalized] : [normalized, upperCode]) {
    try {
      const found = proj4.defs(candidate) as Proj4DefLike | undefined;
      if (found && typeof found === "object") {
        matchedKey = candidate;
        rawDef = found;
        break;
      }
    } catch {
      // ignore lookup error for this candidate
    }
  }

  if (!rawDef || !matchedKey) {
    throw new Error(
      `Unsupported or unregistered CRS "${normalized}": cannot construct ESRI WKT for Shapefile .prj. Register a proj4 definition or provide crs.wkt explicitly via set_project_crs.`,
    );
  }

  if (!hasExplicitDatumOrEllipsoid(rawDef)) {
    throw new Error(
      `CRS "${normalized}" has no explicit datum or ellipsoid parameters in proj4 definition; refusing to guess a datum. Provide crs.wkt explicitly via set_project_crs.`,
    );
  }

  const ProjCtor = (proj4 as unknown as { Proj?: (key: string) => Proj4DefLike }).Proj;
  let resolved: Proj4DefLike = rawDef;
  if (typeof ProjCtor === "function") {
    try {
      const parsed = ProjCtor(matchedKey);
      if (parsed && typeof parsed === "object") {
        resolved = parsed;
      }
    } catch {
      // fall back to rawDef if Proj constructor fails
    }
  }

  const projName = (resolved.projName ?? rawDef.projName)?.toLowerCase();
  const geogcsWkt = buildGeogcsWktFromProjDef(rawDef, resolved, normalized, crs.name);

  if (projName === "longlat") {
    return geogcsWkt;
  }

  const projcsName = sanitizeWktName(crs.name ?? normalized);
  const unitWkt = buildLinearUnitWkt(resolved);

  if (projName === "tmerc" || projName === "utm") {
    let lon0: number;
    let lat0: number;
    let x0: number;
    let y0: number;
    let k0: number;
    if (projName === "utm") {
      const zone = resolved.zone ?? rawDef.zone;
      if (
        resolved.long0 === undefined &&
        (typeof zone !== "number" || !Number.isFinite(zone) || zone < 1 || zone > 60)
      ) {
        throw new Error(
          `Invalid UTM zone in CRS "${normalized}". Provide crs.wkt explicitly via set_project_crs.`,
        );
      }
      lon0 = resolved.long0 !== undefined ? radToDeg(resolved.long0) : zone! * 6 - 183;
      lat0 = resolved.lat0 !== undefined ? radToDeg(resolved.lat0) : 0;
      x0 = resolved.x0 ?? 500000;
      y0 = resolved.y0 ?? (resolved.utmSouth || rawDef.utmSouth ? 10000000 : 0);
      k0 = resolved.k0 ?? 0.9996;
    } else {
      lon0 = resolved.long0 !== undefined ? radToDeg(resolved.long0) : 0;
      lat0 = resolved.lat0 !== undefined ? radToDeg(resolved.lat0) : 0;
      x0 = resolved.x0 ?? 0;
      y0 = resolved.y0 ?? 0;
      k0 = resolved.k0 ?? 1;
    }
    return `PROJCS["${projcsName}",${geogcsWkt},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",${x0}],PARAMETER["False_Northing",${y0}],PARAMETER["Central_Meridian",${lon0}],PARAMETER["Scale_Factor",${k0}],PARAMETER["Latitude_Of_Origin",${lat0}],${unitWkt}]`;
  }

  if (projName === "merc") {
    const lon0 = resolved.long0 !== undefined ? radToDeg(resolved.long0) : 0;
    const latTs = resolved.lat_ts !== undefined ? radToDeg(resolved.lat_ts) : 0;
    const x0 = resolved.x0 ?? 0;
    const y0 = resolved.y0 ?? 0;
    const k0 = resolved.k0 ?? 1;
    if (latTs === 0 && k0 !== 1) {
      return `PROJCS["${projcsName}",${geogcsWkt},PROJECTION["Mercator_1SP"],PARAMETER["False_Easting",${x0}],PARAMETER["False_Northing",${y0}],PARAMETER["Central_Meridian",${lon0}],PARAMETER["Scale_Factor",${k0}],${unitWkt}]`;
    }
    return `PROJCS["${projcsName}",${geogcsWkt},PROJECTION["Mercator"],PARAMETER["False_Easting",${x0}],PARAMETER["False_Northing",${y0}],PARAMETER["Central_Meridian",${lon0}],PARAMETER["Standard_Parallel_1",${latTs}],${unitWkt}]`;
  }

  if (projName === "lcc") {
    const lon0 = resolved.long0 !== undefined ? radToDeg(resolved.long0) : 0;
    const lat0 = resolved.lat0 !== undefined ? radToDeg(resolved.lat0) : 0;
    const lat1 = resolved.lat1 !== undefined ? radToDeg(resolved.lat1) : lat0;
    const lat2 = resolved.lat2 !== undefined ? radToDeg(resolved.lat2) : lat1;
    const x0 = resolved.x0 ?? 0;
    const y0 = resolved.y0 ?? 0;
    return `PROJCS["${projcsName}",${geogcsWkt},PROJECTION["Lambert_Conformal_Conic"],PARAMETER["False_Easting",${x0}],PARAMETER["False_Northing",${y0}],PARAMETER["Central_Meridian",${lon0}],PARAMETER["Standard_Parallel_1",${lat1}],PARAMETER["Standard_Parallel_2",${lat2}],PARAMETER["Latitude_Of_Origin",${lat0}],${unitWkt}]`;
  }

  if (projName === "aea") {
    const lon0 = resolved.long0 !== undefined ? radToDeg(resolved.long0) : 0;
    const lat0 = resolved.lat0 !== undefined ? radToDeg(resolved.lat0) : 0;
    const lat1 = resolved.lat1 !== undefined ? radToDeg(resolved.lat1) : 0;
    const lat2 = resolved.lat2 !== undefined ? radToDeg(resolved.lat2) : 0;
    const x0 = resolved.x0 ?? 0;
    const y0 = resolved.y0 ?? 0;
    return `PROJCS["${projcsName}",${geogcsWkt},PROJECTION["Albers"],PARAMETER["False_Easting",${x0}],PARAMETER["False_Northing",${y0}],PARAMETER["Central_Meridian",${lon0}],PARAMETER["Standard_Parallel_1",${lat1}],PARAMETER["Standard_Parallel_2",${lat2}],PARAMETER["Latitude_Of_Origin",${lat0}],${unitWkt}]`;
  }

  throw new Error(
    `Cannot losslessly construct ESRI WKT for CRS "${normalized}" with projection "${projName ?? "unknown"}". Provide crs.wkt explicitly via set_project_crs.`,
  );
}

function normalizeCpgEncoding(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^cp/, "windows-");
  if (cleaned === "utf8" || cleaned === "utf-8" || cleaned === "65001") {
    return "utf-8";
  }
  if (cleaned === "gbk" || cleaned === "gb2312" || cleaned === "windows-936" || cleaned === "936") {
    return "gbk";
  }
  if (cleaned === "gb18030") {
    return "gb18030";
  }
  try {
    // Verify TextDecoder accepts this encoding label
    new TextDecoder(raw.trim());
    return raw.trim();
  } catch {
    return "utf-8";
  }
}

async function detectShapefileEncoding(shpPath: string, dbfPath?: string): Promise<string> {
  const basePath = dbfPath
    ? dbfPath.replace(/\.dbf$/i, "")
    : shpPath.replace(/\.shp$/i, "");
  for (const candidate of [`${basePath}.cpg`, `${basePath}.CPG`]) {
    try {
      const content = await readFile(candidate, "utf8");
      if (content.trim() !== "") {
        return normalizeCpgEncoding(content);
      }
    } catch {
      // sibling .cpg not present
    }
  }
  return "utf-8";
}

function normalizeImportedShapefileProperties(
  collection: {
    type: string;
    features?: Array<{ properties?: Record<string, unknown> | null }>;
  },
): void {
  if (!Array.isArray(collection.features)) {
    return;
  }
  for (const feature of collection.features) {
    const props = feature.properties;
    if (!props || typeof props !== "object") {
      continue;
    }
    // Map truncated DBF field name `elevatio` back to `elevation`
    if (!("elevation" in props) && "elevatio" in props) {
      props.elevation = props.elevatio;
      delete props.elevatio;
    }
    // Also check case-insensitive ELEVATION / ELEVATIO
    for (const key of Object.keys(props)) {
      const lower = key.toLowerCase();
      if (lower === "elevation" && key !== "elevation" && !("elevation" in props)) {
        props.elevation = props[key];
      } else if (lower === "elevatio" && !("elevation" in props)) {
        props.elevation = props[key];
        delete props[key];
      }
    }
  }
}

export async function parseShapefileToEntities(paths: {
  shpPath: string;
  dbfPath?: string;
  encoding?: string;
}): Promise<ReturnType<typeof parseGeoJsonObjectToEntities>> {
  const encoding =
    paths.encoding ?? (await detectShapefileEncoding(paths.shpPath, paths.dbfPath));
  const collection = await shapefile.read(paths.shpPath, paths.dbfPath, {
    encoding,
  });
  normalizeImportedShapefileProperties(
    collection as unknown as {
      type: string;
      features?: Array<{ properties?: Record<string, unknown> | null }>;
    },
  );
  return parseGeoJsonObjectToEntities(
    collection as unknown as Parameters<typeof parseGeoJsonObjectToEntities>[0],
    { source: "shapefile" },
  );
}

// --- UTF-8 dBase III DBF writer ---

type DbfFieldDef = {
  sourceKey: string;
  dbfName: string; // max 10 ASCII bytes
  type: "C" | "N" | "L";
  size: number;
  decimals: number;
};

function sanitizeDbfFieldName(key: string, used: Set<string>): string {
  // DBF allows up to 10 ASCII chars in field descriptors
  let base = key
    .replace(/[^\x20-\x7E]/g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .slice(0, 10);
  if (!base) {
    base = "FIELD";
  }
  let candidate = base;
  let counter = 1;
  while (used.has(candidate.toUpperCase())) {
    const suffix = String(counter++);
    candidate = `${base.slice(0, Math.max(1, 10 - suffix.length))}${suffix}`;
  }
  used.add(candidate.toUpperCase());
  return candidate;
}

function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return buf;
  }
  let end = maxBytes;
  // Back up if we landed in the middle of a UTF-8 multi-byte sequence (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end);
}

function buildUtf8Dbf(rows: Array<Record<string, unknown>>): Uint8Array {
  const keys: string[] = [];
  const keySet = new Set<string>();
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "object") continue;
      if (!keySet.has(k)) {
        keySet.add(k);
        keys.push(k);
      }
    }
  }

  const usedNames = new Set<string>();
  const fields: DbfFieldDef[] = keys.map((sourceKey) => {
    let allBool = true;
    let allNum = true;
    let hasFloat = false;
    let maxBytes = 1;

    for (const row of rows) {
      const val = row[sourceKey];
      if (val === undefined || val === null) continue;
      if (typeof val !== "boolean") allBool = false;
      if (typeof val !== "number" || !Number.isFinite(val)) {
        allNum = false;
      } else if (!Number.isInteger(val)) {
        hasFloat = true;
      }
      const strVal = String(val);
      const byteLen = Buffer.byteLength(strVal, "utf8");
      if (byteLen > maxBytes) maxBytes = byteLen;
    }

    const dbfName = sanitizeDbfFieldName(sourceKey, usedNames);
    if (allBool) {
      return { sourceKey, dbfName, type: "L", size: 1, decimals: 0 };
    }
    if (allNum) {
      return {
        sourceKey,
        dbfName,
        type: "N",
        size: 18,
        decimals: hasFloat ? 6 : 0,
      };
    }
    return {
      sourceKey,
      dbfName,
      type: "C",
      size: Math.min(254, Math.max(1, maxBytes)),
      decimals: 0,
    };
  });

  if (fields.length === 0) {
    fields.push({
      sourceKey: "__fid__",
      dbfName: "FID",
      type: "N",
      size: 10,
      decimals: 0,
    });
  }

  const headerLength = 32 + fields.length * 32 + 1;
  const recordLength = 1 + fields.reduce((sum, f) => sum + f.size, 0);
  const totalBytes = headerLength + rows.length * recordLength + 1;
  const out = Buffer.alloc(totalBytes, 0);

  const now = new Date();
  out.writeUInt8(0x03, 0); // dBase III
  out.writeUInt8(Math.max(0, now.getFullYear() - 1900) & 0xff, 1);
  out.writeUInt8(now.getMonth() + 1, 2);
  out.writeUInt8(now.getDate(), 3);
  out.writeUInt32LE(rows.length, 4);
  out.writeUInt16LE(headerLength, 8);
  out.writeUInt16LE(recordLength, 10);
  out.writeUInt8(0x00, 29); // LDID 0x00; encoding declared by sibling .cpg UTF-8

  fields.forEach((field, idx) => {
    const descOffset = 32 + idx * 32;
    const nameBytes = Buffer.from(field.dbfName, "ascii").subarray(0, 10);
    nameBytes.copy(out, descOffset);
    out.writeUInt8(field.type.charCodeAt(0), descOffset + 11);
    out.writeUInt8(field.size, descOffset + 16);
    out.writeUInt8(field.decimals, descOffset + 17);
  });

  out.writeUInt8(0x0d, headerLength - 1);

  let offset = headerLength;
  rows.forEach((row, rowIdx) => {
    out.writeUInt8(0x20, offset); // active record flag
    offset += 1;
    for (const field of fields) {
      const val =
        field.sourceKey === "__fid__" ? rowIdx + 1 : row[field.sourceKey];
      if (field.type === "L") {
        const ch =
          val === true ? 0x54 : val === false ? 0x46 : 0x3f;
        out.writeUInt8(ch, offset);
      } else if (field.type === "N") {
        out.fill(0x20, offset, offset + field.size);
        if (typeof val === "number" && Number.isFinite(val)) {
          let formatted =
            field.decimals > 0 ? val.toFixed(field.decimals) : String(Math.round(val));
          if (formatted.length > field.size) {
            formatted = val.toPrecision(Math.max(1, field.size - 6));
          }
          if (formatted.length > field.size) {
            formatted = formatted.slice(0, field.size);
          }
          const bytes = Buffer.from(formatted, "ascii");
          bytes.copy(out, offset + (field.size - bytes.length));
        }
      } else {
        out.fill(0x20, offset, offset + field.size);
        if (val !== undefined && val !== null) {
          const bytes = truncateUtf8Bytes(String(val), field.size);
          bytes.copy(out, offset);
        }
      }
      offset += field.size;
    }
  });

  out.writeUInt8(0x1a, offset); // EOF marker
  return new Uint8Array(out);
}

// --- Minimal standard STORE ZIP writer ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoreZip(
  entries: Array<{ name: string; data: Uint8Array }>,
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.from(entry.data);
    const checksum = crc32(dataBuf);
    const size = dataBuf.byteLength;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(0, 10); // STORE
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + size;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

function ringSignedArea(ring: number[][]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return sum / 2;
}

function orientShapefilePolygonRings(rings: number[][][]): number[][][] {
  return rings.map((ring, idx) => {
    const area = ringSignedArea(ring);
    // ESRI Shapefile spec: outer ring clockwise (area < 0), inner holes CCW (area > 0)
    const shouldBeClockwise = idx === 0;
    if ((shouldBeClockwise && area > 0) || (!shouldBeClockwise && area < 0)) {
      return [...ring].reverse();
    }
    return ring;
  });
}

function writeShpShx(
  rows: Array<Record<string, unknown>>,
  geometryType: "POINT" | "POLYLINE" | "POLYGON",
  geometries: unknown[],
): Promise<{ shp: Uint8Array; shx: Uint8Array }> {
  return new Promise((resolve, reject) => {
    shpwrite.write(
      rows,
      geometryType,
      geometries,
      (err: unknown, result: { shp: DataView; shx: DataView }) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({
          shp: new Uint8Array(
            result.shp.buffer,
            result.shp.byteOffset,
            result.shp.byteLength,
          ),
          shx: new Uint8Array(
            result.shx.buffer,
            result.shx.byteOffset,
            result.shx.byteLength,
          ),
        });
      },
    );
  });
}

export type ShapefileExportOptions = {
  crs?: ProjectCrs;
  folder?: string;
  types?: {
    point?: string;
    polyline?: string;
    polygon?: string;
  };
};

export async function exportEntitiesToShapefileZip(
  entities: readonly Entity2D[],
  options: ShapefileExportOptions = {},
): Promise<Uint8Array> {
  const { featureCollection } = exportEntitiesToGeoJsonWithReport(entities);
  const folder = options.folder ?? "cad-mcp-shapefile";
  const layerNames = {
    point: options.types?.point ?? "points",
    polyline: options.types?.polyline ?? "lines",
    polygon: options.types?.polygon ?? "polygons",
  };
  const prjBytes = new Uint8Array(Buffer.from(buildEsriWktForCrs(options.crs), "utf8"));
  const cpgBytes = new Uint8Array(Buffer.from("UTF-8", "utf8"));

  const pointFeatures = featureCollection.features.filter(
    (f) => f.geometry?.type === "Point",
  );
  const lineFeatures = featureCollection.features.filter(
    (f) => f.geometry?.type === "LineString",
  );
  const polygonFeatures = featureCollection.features.filter(
    (f) => f.geometry?.type === "Polygon",
  );

  const zipEntries: Array<{ name: string; data: Uint8Array }> = [];

  const addLayer = async (
    baseName: string,
    geometryType: "POINT" | "POLYLINE" | "POLYGON",
    rows: Array<Record<string, unknown>>,
    geometries: unknown[],
  ) => {
    if (rows.length === 0) return;
    const { shp, shx } = await writeShpShx(rows, geometryType, geometries);
    const dbf = buildUtf8Dbf(rows);
    const prefix = folder ? `${folder.replace(/\/+$/, "")}/${baseName}` : baseName;
    zipEntries.push(
      { name: `${prefix}.shp`, data: shp },
      { name: `${prefix}.shx`, data: shx },
      { name: `${prefix}.dbf`, data: dbf },
      { name: `${prefix}.prj`, data: prjBytes },
      { name: `${prefix}.cpg`, data: cpgBytes },
    );
  };

  if (pointFeatures.length > 0) {
    await addLayer(
      layerNames.point,
      "POINT",
      pointFeatures.map((f) => ({ ...(f.properties ?? {}) })),
      pointFeatures.map((f) => (f.geometry as { type: "Point"; coordinates: number[] }).coordinates),
    );
  }

  if (lineFeatures.length > 0) {
    await addLayer(
      layerNames.polyline,
      "POLYLINE",
      lineFeatures.map((f) => ({ ...(f.properties ?? {}) })),
      lineFeatures.map((f) => [
        (f.geometry as { type: "LineString"; coordinates: number[][] }).coordinates,
      ]),
    );
  }

  if (polygonFeatures.length > 0) {
    await addLayer(
      layerNames.polygon,
      "POLYGON",
      polygonFeatures.map((f) => ({ ...(f.properties ?? {}) })),
      polygonFeatures.map((f) =>
        orientShapefilePolygonRings(
          (f.geometry as { type: "Polygon"; coordinates: number[][][] }).coordinates,
        ),
      ),
    );
  }

  return buildStoreZip(zipEntries);
}
