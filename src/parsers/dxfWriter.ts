import type { Entity, Entity2D } from "../core/types.js";
import { DEFAULT_LAYER } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";

type GeometryBody = { kind: string; body: string };
type EncodedRecord = { kind: string; body: string; entityProps: string; linetype?: string; layer: string };
type ParsedColor = Readonly<{ aci: number; tc?: number }>;
type SkippedEntity = { id: string; type?: Entity["type"]; reason: string };

export interface DxfLayerSpec { name: string; color?: string; visible?: boolean; }
export interface DxfExportOptions { layers?: readonly DxfLayerSpec[]; includeHidden?: boolean; }
export type DxfExport = { dxf: string; entity_count: number; skipped_entities: SkippedEntity[]; };

const TEXT_STYLE = "Standard";
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const INVALID_LAYER_CHAR = /[<>/\\":;?*|,=`]/;
const HEX6_RE = /^[0-9a-fA-F]{6}$/;
const HEX3_RE = /^[0-9a-fA-F]{3}$/;
const DEFAULT_COLOR: ParsedColor = Object.freeze({ aci: 7 });
const COLOR_CACHE_LIMIT = 1024;
const colorCache = new Map<string, ParsedColor>();
const deg = (rad: number) => rad * (180 / Math.PI);
const posNum = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);

export const ACI_PALETTE: ReadonlyArray<readonly [number, number, number, number]> = [
  [1, 255, 0, 0], [2, 255, 255, 0], [3, 0, 255, 0], [4, 0, 255, 255],
  [5, 0, 0, 255], [6, 255, 0, 255], [7, 255, 255, 255], [8, 128, 128, 128],
  [9, 192, 192, 192], [30, 255, 127, 0], [250, 51, 51, 51],
];

function parseColor(color?: string): ParsedColor {
  if (typeof color !== "string") return DEFAULT_COLOR;
  const cached = colorCache.get(color);
  if (cached !== undefined) return cached;
  const s = color.trim().replace(/^#/, "");
  let r: number;
  let g: number;
  let b: number;
  if (HEX6_RE.test(s)) {
    r = parseInt(s.slice(0, 2), 16);
    g = parseInt(s.slice(2, 4), 16);
    b = parseInt(s.slice(4, 6), 16);
  } else if (HEX3_RE.test(s)) {
    r = parseInt(s[0] + s[0], 16);
    g = parseInt(s[1] + s[1], 16);
    b = parseInt(s[2] + s[2], 16);
  } else {
    return DEFAULT_COLOR;
  }
  let bestAci = 7, bestDist = Infinity;
  for (const [aci, pr, pg, pb] of ACI_PALETTE) {
    const dist = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (dist < bestDist) { bestDist = dist; bestAci = aci; }
  }
  const parsed: ParsedColor = Object.freeze({ aci: bestAci, tc: (r << 16) | (g << 8) | b });
  if (colorCache.size < COLOR_CACHE_LIMIT) colorCache.set(color, parsed);
  return parsed;
}

function polyline(coords: readonly number[], closed: boolean): GeometryBody {
  const parts: string[] = [`100\r\nAcDbPolyline\r\n90\r\n${coords.length / 2}\r\n70\r\n${closed ? 1 : 0}\r\n`];
  for (let i = 0; i < coords.length; i += 2) parts.push(`10\r\n${coords[i]}\r\n20\r\n${coords[i + 1]}\r\n`);
  return { kind: "LWPOLYLINE", body: parts.join("") };
}

function encodeMtext(x: number, y: number, raw: string, h: number, w: number, rot = 0): GeometryBody {
  const norm = raw.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\n/g, "\\P");
  const parts: string[] = [
    `100\r\nAcDbMText\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n40\r\n${h}\r\n41\r\n${w}\r\n71\r\n1\r\n72\r\n5\r\n`,
  ];
  for (let off = 0; off + 250 < norm.length; off += 250) parts.push(`3\r\n${norm.slice(off, off + 250)}\r\n`);
  parts.push(`1\r\n${norm.slice(Math.floor(Math.max(0, norm.length - 1) / 250) * 250)}\r\n7\r\n${TEXT_STYLE}\r\n50\r\n${rot}\r\n`);
  return { kind: "MTEXT", body: parts.join("") };
}

function buildGeometry(entity: Entity2D): GeometryBody | string {
  const coords = entity.coords;
  if (!Array.isArray(coords) || !coords.every(Number.isFinite)) return "invalid coordinates";
  const [x, y, a, b, c] = coords;
  const p = entity.properties;
  const bad = "invalid geometry for this entity type";

  switch (entity.type) {
    case "point":
      return coords.length === 2
        ? { kind: "POINT", body: `100\r\nAcDbPoint\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n` }
        : bad;
    case "line":
      return coords.length === 4
        ? { kind: "LINE", body: `100\r\nAcDbLine\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n11\r\n${a}\r\n21\r\n${b}\r\n31\r\n0\r\n` }
        : bad;
    case "circle":
      return coords.length === 3 && a > 0
        ? { kind: "CIRCLE", body: `100\r\nAcDbCircle\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n40\r\n${a}\r\n` }
        : bad;
    case "arc": {
      if (coords.length !== 5 || a <= 0) return bad;
      const startDeg = deg(b);
      const endDeg = deg(c);
      return Number.isFinite(startDeg) && Number.isFinite(endDeg)
        ? { kind: "ARC", body: `100\r\nAcDbCircle\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n40\r\n${a}\r\n100\r\nAcDbArc\r\n50\r\n${startDeg}\r\n51\r\n${endDeg}\r\n` }
        : bad;
    }
    case "rectangle": {
      if (coords.length !== 4 || a <= 0 || b <= 0 || !Number.isFinite(x + a) || !Number.isFinite(y + b)) return bad;
      const r = Math.min(posNum(p?.cornerRadius, 0), a / 2, b / 2);
      if (r <= 0) return polyline([x, y, x + a, y, x + a, y + b, x, y + b], true);
      const blg = Math.SQRT2 - 1;
      const verts: readonly [number, number, number][] = [
        [x + r, y, 0], [x + a - r, y, blg], [x + a, y + r, 0], [x + a, y + b - r, blg],
        [x + a - r, y + b, 0], [x + r, y + b, blg], [x, y + b - r, 0], [x, y + r, blg],
      ];
      const parts: string[] = ["100\r\nAcDbPolyline\r\n90\r\n8\r\n70\r\n1\r\n"];
      for (const [vx, vy, bulge] of verts) {
        parts.push(bulge ? `10\r\n${vx}\r\n20\r\n${vy}\r\n42\r\n${bulge}\r\n` : `10\r\n${vx}\r\n20\r\n${vy}\r\n`);
      }
      return { kind: "LWPOLYLINE", body: parts.join("") };
    }
    case "polygon":
    case "polyline":
      return coords.length >= 4 && coords.length % 2 === 0 ? polyline(coords, entity.type === "polyline" ? Boolean(entity.closed) : Boolean(p?.closed)) : bad;
    case "ellipse": {
      if (coords.length < 4 || a <= 0 || b <= 0) return bad;
      const rot = coords.length >= 5 && Number.isFinite(c) ? c : 0;
      const swap = b > a, major = swap ? b : a, minor = swap ? a : b, ang = swap ? rot + Math.PI / 2 : rot;
      return {
        kind: "ELLIPSE",
        body: `100\r\nAcDbEllipse\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n11\r\n${major * Math.cos(ang)}\r\n21\r\n${major * Math.sin(ang)}\r\n31\r\n0\r\n40\r\n${minor / major}\r\n41\r\n0\r\n42\r\n${Math.PI * 2}\r\n`,
      };
    }
    case "spline": {
      if (coords.length < 4 || coords.length % 2 !== 0) return bad;
      const n = coords.length / 2;
      const d = Math.max(1, Math.min(typeof p?.degree === "number" && Number.isFinite(p.degree) ? Math.floor(p.degree) : 3, n - 1));
      const inner = n - d - 1;
      const innerCount = Math.max(0, inner);
      const knotCount = (d + 1) * 2 + innerCount;
      const parts: string[] = [
        `100\r\nAcDbSpline\r\n70\r\n${p?.closed ? 9 : 8}\r\n71\r\n${d}\r\n72\r\n${knotCount}\r\n73\r\n${n}\r\n74\r\n0\r\n`,
      ];
      for (let i = 0; i <= d; i++) parts.push("40\r\n0\r\n");
      for (let i = 0; i < innerCount; i++) parts.push(`40\r\n${(i + 1) / (inner + 1)}\r\n`);
      for (let i = 0; i <= d; i++) parts.push("40\r\n1\r\n");
      for (let i = 0; i < coords.length; i += 2) parts.push(`10\r\n${coords[i]}\r\n20\r\n${coords[i + 1]}\r\n30\r\n0\r\n`);
      return { kind: "SPLINE", body: parts.join("") };
    }
    case "text": {
      const { content, height, rotation = 0 } = p ?? {};
      if (coords.length !== 2 || typeof height !== "number" || !Number.isFinite(height) || height <= 0 || typeof rotation !== "number" || !Number.isFinite(rotation)) {
        return "invalid single-line text position, height or rotation";
      }
      if (typeof content !== "string" || !content.length || content.length > 255 || CONTROL_CHAR.test(content)) {
        return "TEXT requires 1–255 characters with no line breaks or control characters";
      }
      return {
        kind: "TEXT",
        body: `100\r\nAcDbText\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n40\r\n${height}\r\n1\r\n${content}\r\n50\r\n${rotation}\r\n7\r\n${TEXT_STYLE}\r\n100\r\nAcDbText\r\n73\r\n0\r\n`,
      };
    }
    case "mtext":
      return coords.length < 2
        ? "invalid MTEXT position"
        : encodeMtext(x, y, typeof p?.content === "string" ? p.content : "", posNum(p?.height, 2.5), posNum(p?.width, 50), typeof p?.rotation === "number" && Number.isFinite(p.rotation) ? p.rotation : 0);
    case "dimension": {
      if (coords.length < 2) return "invalid dimension coordinates";
      const sub = typeof p?.subtype === "string" ? p.subtype : "dimension";
      let label = typeof p?.text === "string" && p.text.trim() ? p.text.trim() : "";
      if (!label) {
        if ((sub === "add_linear_dimension" || sub === "add_aligned_dimension") && coords.length >= 4) label = `${Number(Math.hypot(a - x, b - y).toFixed(2))}`;
        else if (sub === "add_radius_dimension" && typeof p?.radius === "number") label = `R${Number(p.radius.toFixed(2))}`;
        else if (sub === "add_diameter_dimension" && typeof p?.radius === "number") label = `Ø${Number((p.radius * 2).toFixed(2))}`;
        else if (sub === "add_angular_dimension" && coords.length >= 6) {
          let d = Math.abs(Math.atan2(coords[5] - y, coords[4] - x) - Math.atan2(b - y, a - x));
          if (d > Math.PI) d = Math.PI * 2 - d;
          label = `${((d * 180) / Math.PI).toFixed(1)}°`;
        } else label = sub;
      }
      return encodeMtext(coords.length >= 4 ? (x + a) / 2 : x, coords.length >= 4 ? (y + b) / 2 : y, label, 2.5, 40);
    }
    case "leader":
    case "multileader":
      return coords.length >= 4 && coords.length % 2 === 0 ? polyline(coords, false) : bad;
    case "table": {
      if (coords.length < 2) return "invalid table position";
      const cells = Array.isArray(p?.cells) ? (p.cells as unknown[][]) : [];
      const text = cells.map((r) => (Array.isArray(r) ? r.map((v) => String(v ?? "")).join(" | ") : "")).filter((l) => l.trim()).join("\n");
      return encodeMtext(x, y, text || "Table", 2.5, 80);
    }
    case "symbol":
      if (coords.length < 2) return "invalid symbol position";
      if (p?.subtype === "add_center_line" && coords.length >= 4) {
        return { kind: "LINE", body: `100\r\nAcDbLine\r\n10\r\n${x}\r\n20\r\n${y}\r\n30\r\n0\r\n11\r\n${a}\r\n21\r\n${b}\r\n31\r\n0\r\n` };
      }
      return encodeMtext(x, y, String(p?.roughness ?? p?.tolerance ?? p?.symbol ?? p?.kind ?? p?.subtype ?? "SYM"), 2.5, 40);
    default:
      return "unsupported entity type";
  }
}

function encodeEntity(entity: Entity2D): EncodedRecord | string {
  const geom = buildGeometry(entity);
  if (typeof geom === "string") return geom;
  let entityProps = "";
  let linetype: string | undefined;
  const p = entity.properties;
  if (typeof p?.color === "string") {
    const { aci, tc } = parseColor(p.color);
    entityProps += tc !== undefined ? `62\r\n${aci}\r\n420\r\n${tc}\r\n` : `62\r\n${aci}\r\n`;
  }
  const rawLt = typeof p?.linetype === "string" ? p.linetype.trim() : "";
  if (rawLt && !CONTROL_CHAR.test(rawLt) && !INVALID_LAYER_CHAR.test(rawLt)) { linetype = rawLt; entityProps += `6\r\n${rawLt}\r\n`; }
  if (typeof p?.lineweight === "number" && Number.isFinite(p.lineweight) && p.lineweight > 0) entityProps += `370\r\n${Math.round(p.lineweight * 100)}\r\n`;
  return { kind: geom.kind, body: geom.body, entityProps, linetype, layer: "" };
}

function writeDocument(
  entities: readonly EncodedRecord[], layers: readonly DxfLayerSpec[], extraLinetypes: readonly string[],
): string {
  const out: string[] = [];
  let nextHandle = 1;
  const handle = () => (nextHandle++).toString(16).toUpperCase();
  const pushTag = (code: number, value: string | number) => { out.push(`${code}\r\n${value}\r\n`); };
  const table = (name: string, subclass: string, records: readonly string[]): string[] => {
    const owner = handle();
    out.push(`0\r\nTABLE\r\n2\r\n${name}\r\n5\r\n${owner}\r\n330\r\n0\r\n100\r\nAcDbSymbolTable\r\n70\r\n${records.length}\r\n`);
    if (name === "DIMSTYLE") out.push("100\r\nAcDbDimStyleTable\r\n71\r\n0\r\n");
    const handles = records.map((rec) => {
      const id = handle();
      out.push(`0\r\n${name}\r\n5\r\n${id}\r\n330\r\n${owner}\r\n100\r\nAcDbSymbolTableRecord\r\n100\r\n${subclass}\r\n`, rec);
      return id;
    });
    pushTag(0, "ENDTAB");
    return handles;
  };
  const entityHeader = (type: string, owner: string, layer: string, extra?: string) => {
    out.push(`0\r\n${type}\r\n5\r\n${handle()}\r\n330\r\n${owner}\r\n100\r\nAcDbEntity\r\n8\r\n${layer}\r\n`);
    if (extra) out.push(extra);
  };

  const rootDict = handle(), plotStyles = handle(), normalPlotStyle = handle();
  const blockNames = ["*Model_Space", "*Paper_Space"];
  const ltypeNames = ["ByBlock", "ByLayer", "Continuous"];
  const ltypeSeen = new Set(["BYBLOCK", "BYLAYER", "CONTINUOUS"]);
  for (const lt of extraLinetypes) if (!ltypeSeen.has(lt.toUpperCase())) { ltypeSeen.add(lt.toUpperCase()); ltypeNames.push(lt); }
  const tblDefs: Array<[string, string, string[]]> = [
    ["VPORT", "AcDbViewportTableRecord", []],
    ["LTYPE", "AcDbLinetypeTableRecord", ltypeNames.map((n) => `2\r\n${n}\r\n70\r\n0\r\n3\r\n${n === "Continuous" ? "Solid line" : n}\r\n72\r\n65\r\n73\r\n0\r\n40\r\n0\r\n`)],
    ["LAYER", "AcDbLayerTableRecord", layers.map((l) => {
      const { aci, tc } = parseColor(l.color);
      const tcPart = tc !== undefined ? `420\r\n${tc}\r\n` : "";
      return `2\r\n${l.name}\r\n70\r\n0\r\n62\r\n${l.visible === false ? -aci : aci}\r\n${tcPart}6\r\nContinuous\r\n370\r\n-3\r\n390\r\n${normalPlotStyle}\r\n`;
    })],
    ["STYLE", "AcDbTextStyleTableRecord", [`2\r\n${TEXT_STYLE}\r\n70\r\n0\r\n40\r\n0\r\n41\r\n1\r\n50\r\n0\r\n71\r\n0\r\n42\r\n2.5\r\n3\r\narial.ttf\r\n4\r\n\r\n`]],
    ["VIEW", "AcDbViewTableRecord", []], ["UCS", "AcDbUCSTableRecord", []],
    ["APPID", "AcDbRegAppTableRecord", ["2\r\nACAD\r\n70\r\n0\r\n"]], ["DIMSTYLE", "AcDbDimStyleTableRecord", []],
  ];

  pushTag(0, "SECTION");
  pushTag(2, "TABLES");
  for (const [n, sc, recs] of tblDefs) table(n, sc, recs);
  const spaceOwners = table("BLOCK_RECORD", "AcDbBlockTableRecord", blockNames.map((n) => `2\r\n${n}\r\n70\r\n0\r\n280\r\n1\r\n281\r\n0\r\n`));
  pushTag(0, "ENDSEC");
  pushTag(0, "SECTION");
  pushTag(2, "BLOCKS");
  blockNames.forEach((name, i) => {
    entityHeader("BLOCK", spaceOwners[i], DEFAULT_LAYER);
    out.push(`100\r\nAcDbBlockBegin\r\n2\r\n${name}\r\n70\r\n0\r\n10\r\n0\r\n20\r\n0\r\n30\r\n0\r\n3\r\n${name}\r\n1\r\n\r\n`);
    entityHeader("ENDBLK", spaceOwners[i], DEFAULT_LAYER);
    pushTag(100, "AcDbBlockEnd");
  });
  pushTag(0, "ENDSEC");
  pushTag(0, "SECTION");
  pushTag(2, "ENTITIES");
  for (const { kind, layer, body, entityProps } of entities) {
    entityHeader(kind, spaceOwners[0], layer, entityProps);
    out.push(body);
  }
  out.push(
    `0\r\nENDSEC\r\n0\r\nSECTION\r\n2\r\nOBJECTS\r\n`,
    `0\r\nDICTIONARY\r\n5\r\n${rootDict}\r\n330\r\n0\r\n100\r\nAcDbDictionary\r\n281\r\n1\r\n3\r\nACAD_PLOTSTYLENAME\r\n350\r\n${plotStyles}\r\n`,
    `0\r\nACDBDICTIONARYWDFLT\r\n5\r\n${plotStyles}\r\n330\r\n${rootDict}\r\n100\r\nAcDbDictionary\r\n281\r\n1\r\n3\r\nNormal\r\n350\r\n${normalPlotStyle}\r\n100\r\nAcDbDictionaryWithDefault\r\n340\r\n${normalPlotStyle}\r\n`,
    `0\r\nACDBPLACEHOLDER\r\n5\r\n${normalPlotStyle}\r\n330\r\n${plotStyles}\r\n0\r\nENDSEC\r\n0\r\nEOF\r\n`,
  );
  return `0\r\nSECTION\r\n2\r\nHEADER\r\n9\r\n$ACADVER\r\n1\r\nAC1024\r\n9\r\n$HANDSEED\r\n5\r\n${handle()}\r\n9\r\n$INSUNITS\r\n70\r\n4\r\n9\r\n$MEASUREMENT\r\n70\r\n1\r\n0\r\nENDSEC\r\n${out.join("")}`;
}

export function exportDxfSelection(entities: readonly Entity[], entityIds?: readonly string[], options?: DxfExportOptions): DxfExport {
  const pending = entityIds?.length ? new Set(entityIds) : undefined;
  const includeHidden = options?.includeHidden === true;
  const layerMeta = new Map<string, DxfLayerSpec>();
  const hiddenUpper = new Set<string>();
  for (const spec of options?.layers ?? []) {
    const key = spec.name.toUpperCase();
    layerMeta.set(key, spec);
    if (spec.visible === false) hiddenUpper.add(key);
  }
  const records: EncodedRecord[] = [];
  const layers = new Map<string, DxfLayerSpec>([[DEFAULT_LAYER, layerMeta.get(DEFAULT_LAYER) ?? { name: DEFAULT_LAYER, visible: true }]]);
  const extraLinetypes: string[] = [];
  const skipped_entities: SkippedEntity[] = [];

  for (const entity of entities) {
    if (pending ? !pending.delete(entity.id) : !is2dEntity(entity)) continue;
    const layer = entity.layer ?? DEFAULT_LAYER;
    const key = layer.toUpperCase();
    if (!includeHidden && hiddenUpper.has(key)) {
      if (pending) skipped_entities.push({ id: entity.id, type: entity.type, reason: "entity is on a hidden layer" });
      continue;
    }
    const body = !is2dEntity(entity)
      ? "unsupported entity type"
      : !layer.trim() || layer.length > 255 || CONTROL_CHAR.test(layer) || INVALID_LAYER_CHAR.test(layer)
        ? "invalid DXF layer name"
        : encodeEntity(entity);
    if (typeof body === "string") { skipped_entities.push({ id: entity.id, type: entity.type, reason: body }); continue; }
    const meta = layerMeta.get(key);
    const canonical = layers.get(key)?.name ?? meta?.name ?? layer;
    if (!layers.has(key)) layers.set(key, { name: canonical, color: meta?.color, visible: meta?.visible ?? true });
    if (body.linetype) extraLinetypes.push(body.linetype);
    body.layer = canonical;
    records.push(body);
  }
  for (const id of pending ?? []) skipped_entities.push({ id, reason: "entity not found" });
  return { dxf: writeDocument(records, [...layers.values()], extraLinetypes), entity_count: records.length, skipped_entities };
}

export function exportDxf(entities: readonly Entity[], options?: DxfExportOptions): string {
  return exportDxfSelection(entities, undefined, options).dxf;
}
