import type { Entity, Entity2D } from "../core/types.js";
import { DEFAULT_LAYER } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";

type Tag = readonly [code: number, value: string | number];
type RecordBody = { kind: string; tags: Tag[]; entityTags?: Tag[]; linetype?: string };
type SkippedEntity = { id: string; type?: Entity["type"]; reason: string };

export interface DxfLayerSpec { name: string; color?: string; visible?: boolean; }
export interface DxfExportOptions { layers?: readonly DxfLayerSpec[]; includeHidden?: boolean; }
export type DxfExport = { dxf: string; entity_count: number; skipped_entities: SkippedEntity[]; };

const TEXT_STYLE = "Standard";
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const INVALID_LAYER_CHAR = /[<>/\\":;?*|,=`]/;
const deg = (rad: number) => rad * (180 / Math.PI);
const pt = (x: number, y: number, code = 10): Tag[] => [[code, x], [code + 10, y], [code + 20, 0]];
const posNum = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);

export const ACI_PALETTE: ReadonlyArray<readonly [number, number, number, number]> = [
  [1, 255, 0, 0], [2, 255, 255, 0], [3, 0, 255, 0], [4, 0, 255, 255],
  [5, 0, 0, 255], [6, 255, 0, 255], [7, 255, 255, 255], [8, 128, 128, 128],
  [9, 192, 192, 192], [30, 255, 127, 0], [250, 51, 51, 51],
];

function parseColor(color?: string): { aci: number; tc?: number } {
  const s = typeof color === "string" ? color.trim().replace(/^#/, "") : "";
  const rgb = /^[0-9a-fA-F]{6}$/.test(s)
    ? [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
    : /^[0-9a-fA-F]{3}$/.test(s)
      ? [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16)]
      : null;
  if (!rgb) return { aci: 7 };
  let bestAci = 7, bestDist = Infinity;
  for (const [aci, r, g, b] of ACI_PALETTE) {
    const dist = (rgb[0] - r) ** 2 + (rgb[1] - g) ** 2 + (rgb[2] - b) ** 2;
    if (dist < bestDist) { bestDist = dist; bestAci = aci; }
  }
  return { aci: bestAci, tc: (rgb[0] << 16) | (rgb[1] << 8) | rgb[2] };
}

function polyline(coords: readonly number[], closed: boolean): RecordBody {
  const tags: Tag[] = [[100, "AcDbPolyline"], [90, coords.length / 2], [70, closed ? 1 : 0]];
  for (let i = 0; i < coords.length; i += 2) tags.push([10, coords[i]], [20, coords[i + 1]]);
  return { kind: "LWPOLYLINE", tags };
}

function encodeMtext(x: number, y: number, raw: string, h: number, w: number, rot = 0): RecordBody {
  const norm = raw.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\n/g, "\\P");
  const tags: Tag[] = [[100, "AcDbMText"], ...pt(x, y), [40, h], [41, w], [71, 1], [72, 5]];
  for (let off = 0; off + 250 < norm.length; off += 250) tags.push([3, norm.slice(off, off + 250)]);
  tags.push([1, norm.slice(Math.floor(Math.max(0, norm.length - 1) / 250) * 250)], [7, TEXT_STYLE], [50, rot]);
  return { kind: "MTEXT", tags };
}

function buildGeometry(entity: Entity2D): RecordBody | string {
  const coords = entity.coords;
  if (!Array.isArray(coords) || !coords.every(Number.isFinite)) return "invalid coordinates";
  const [x, y, a, b, c] = coords;
  const p = entity.properties;
  const bad = "invalid geometry for this entity type";

  switch (entity.type) {
    case "point": return coords.length === 2 ? { kind: "POINT", tags: [[100, "AcDbPoint"], ...pt(x, y)] } : bad;
    case "line": return coords.length === 4 ? { kind: "LINE", tags: [[100, "AcDbLine"], ...pt(x, y), ...pt(a, b, 11)] } : bad;
    case "circle": return coords.length === 3 && a > 0 ? { kind: "CIRCLE", tags: [[100, "AcDbCircle"], ...pt(x, y), [40, a]] } : bad;
    case "arc":
      return coords.length === 5 && a > 0 && Number.isFinite(deg(b)) && Number.isFinite(deg(c))
        ? { kind: "ARC", tags: [[100, "AcDbCircle"], ...pt(x, y), [40, a], [100, "AcDbArc"], [50, deg(b)], [51, deg(c)]] } : bad;
    case "rectangle": {
      if (coords.length !== 4 || a <= 0 || b <= 0 || !Number.isFinite(x + a) || !Number.isFinite(y + b)) return bad;
      const r = Math.min(posNum(p?.cornerRadius, 0), a / 2, b / 2);
      if (r <= 0) return polyline([x, y, x + a, y, x + a, y + b, x, y + b], true);
      const blg = Math.SQRT2 - 1;
      const verts = [[x + r, y, 0], [x + a - r, y, blg], [x + a, y + r, 0], [x + a, y + b - r, blg], [x + a - r, y + b, 0], [x + r, y + b, blg], [x, y + b - r, 0], [x, y + r, blg]];
      const tags: Tag[] = [[100, "AcDbPolyline"], [90, 8], [70, 1]];
      for (const [vx, vy, bulge] of verts) { tags.push([10, vx], [20, vy]); if (bulge) tags.push([42, bulge]); }
      return { kind: "LWPOLYLINE", tags };
    }
    case "polygon":
    case "polyline":
      return coords.length >= 4 && coords.length % 2 === 0 ? polyline(coords, entity.type === "polyline" ? Boolean(entity.closed) : Boolean(p?.closed)) : bad;
    case "ellipse": {
      if (coords.length < 4 || a <= 0 || b <= 0) return bad;
      const rot = coords.length >= 5 && Number.isFinite(c) ? c : 0;
      const swap = b > a, major = swap ? b : a, minor = swap ? a : b, ang = swap ? rot + Math.PI / 2 : rot;
      return { kind: "ELLIPSE", tags: [[100, "AcDbEllipse"], ...pt(x, y), ...pt(major * Math.cos(ang), major * Math.sin(ang), 11), [40, minor / major], [41, 0], [42, Math.PI * 2]] };
    }
    case "spline": {
      if (coords.length < 4 || coords.length % 2 !== 0) return bad;
      const n = coords.length / 2;
      const d = Math.max(1, Math.min(typeof p?.degree === "number" && Number.isFinite(p.degree) ? Math.floor(p.degree) : 3, n - 1));
      const inner = n - d - 1;
      const knots: number[] = [...Array<number>(d + 1).fill(0), ...Array.from({ length: Math.max(0, inner) }, (_, i) => (i + 1) / (inner + 1)), ...Array<number>(d + 1).fill(1)];
      const tags: Tag[] = [[100, "AcDbSpline"], [70, p?.closed ? 9 : 8], [71, d], [72, knots.length], [73, n], [74, 0], ...knots.map((k): Tag => [40, k])];
      for (let i = 0; i < coords.length; i += 2) tags.push(...pt(coords[i], coords[i + 1]));
      return { kind: "SPLINE", tags };
    }
    case "text": {
      const { content, height, rotation = 0 } = p ?? {};
      if (coords.length !== 2 || typeof height !== "number" || !Number.isFinite(height) || height <= 0 || typeof rotation !== "number" || !Number.isFinite(rotation)) {
        return "invalid single-line text position, height or rotation";
      }
      if (typeof content !== "string" || !content.length || content.length > 255 || CONTROL_CHAR.test(content)) {
        return "TEXT requires 1–255 characters with no line breaks or control characters";
      }
      return { kind: "TEXT", tags: [[100, "AcDbText"], ...pt(x, y), [40, height], [1, content], [50, rotation], [7, TEXT_STYLE], [100, "AcDbText"], [73, 0]] };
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
      if (p?.subtype === "add_center_line" && coords.length >= 4) return { kind: "LINE", tags: [[100, "AcDbLine"], ...pt(x, y), ...pt(a, b, 11)] };
      return encodeMtext(x, y, String(p?.roughness ?? p?.tolerance ?? p?.symbol ?? p?.kind ?? p?.subtype ?? "SYM"), 2.5, 40);
    default:
      return "unsupported entity type";
  }
}

function encodeEntity(entity: Entity2D): RecordBody | string {
  const body = buildGeometry(entity);
  if (typeof body === "string") return body;
  const entityTags: Tag[] = [];
  let linetype: string | undefined;
  const p = entity.properties;
  if (typeof p?.color === "string") {
    const { aci, tc } = parseColor(p.color);
    entityTags.push([62, aci]);
    if (tc !== undefined) entityTags.push([420, tc]);
  }
  const rawLt = typeof p?.linetype === "string" ? p.linetype.trim() : "";
  if (rawLt && !CONTROL_CHAR.test(rawLt) && !INVALID_LAYER_CHAR.test(rawLt)) { linetype = rawLt; entityTags.push([6, rawLt]); }
  if (typeof p?.lineweight === "number" && Number.isFinite(p.lineweight) && p.lineweight > 0) entityTags.push([370, Math.round(p.lineweight * 100)]);
  return { ...body, entityTags: entityTags.length ? entityTags : undefined, linetype };
}

function writeDocument(
  entities: readonly (RecordBody & { layer: string })[], layers: readonly DxfLayerSpec[], extraLinetypes: readonly string[],
): string {
  const out: string[] = [];
  let nextHandle = 1;
  const handle = () => (nextHandle++).toString(16).toUpperCase();
  const add = (...entries: Tag[]) => { for (const [c, v] of entries) out.push(`${c}\r\n${v}\r\n`); };
  const table = (name: string, subclass: string, records: Tag[][]): string[] => {
    const owner = handle();
    add([0, "TABLE"], [2, name], [5, owner], [330, "0"], [100, "AcDbSymbolTable"], [70, records.length]);
    if (name === "DIMSTYLE") add([100, "AcDbDimStyleTable"], [71, 0]);
    const handles = records.map((rec) => {
      const id = handle();
      add([0, name], [5, id], [330, owner], [100, "AcDbSymbolTableRecord"], [100, subclass], ...rec);
      return id;
    });
    add([0, "ENDTAB"]);
    return handles;
  };
  const entityHeader = (type: string, owner: string, layer: string, extra?: Tag[]) => {
    add([0, type], [5, handle()], [330, owner], [100, "AcDbEntity"], [8, layer]);
    if (extra?.length) add(...extra);
  };

  const rootDict = handle(), plotStyles = handle(), normalPlotStyle = handle();
  const blockNames = ["*Model_Space", "*Paper_Space"];
  const ltypeNames = ["ByBlock", "ByLayer", "Continuous"];
  const ltypeSeen = new Set(["BYBLOCK", "BYLAYER", "CONTINUOUS"]);
  for (const lt of extraLinetypes) if (!ltypeSeen.has(lt.toUpperCase())) { ltypeSeen.add(lt.toUpperCase()); ltypeNames.push(lt); }
  const tblDefs: Array<[string, string, Tag[][]]> = [
    ["VPORT", "AcDbViewportTableRecord", []],
    ["LTYPE", "AcDbLinetypeTableRecord", ltypeNames.map((n) => [[2, n], [70, 0], [3, n === "Continuous" ? "Solid line" : n], [72, 65], [73, 0], [40, 0]])],
    ["LAYER", "AcDbLayerTableRecord", layers.map((l) => {
      const { aci, tc } = parseColor(l.color);
      return [[2, l.name], [70, 0], [62, l.visible === false ? -aci : aci], ...(tc !== undefined ? ([[420, tc]] as Tag[]) : []), [6, "Continuous"], [370, -3], [390, normalPlotStyle]];
    })],
    ["STYLE", "AcDbTextStyleTableRecord", [[[2, TEXT_STYLE], [70, 0], [40, 0], [41, 1], [50, 0], [71, 0], [42, 2.5], [3, "arial.ttf"], [4, ""]]]],
    ["VIEW", "AcDbViewTableRecord", []], ["UCS", "AcDbUCSTableRecord", []],
    ["APPID", "AcDbRegAppTableRecord", [[[2, "ACAD"], [70, 0]]]], ["DIMSTYLE", "AcDbDimStyleTableRecord", []],
  ];

  add([0, "SECTION"], [2, "TABLES"]);
  for (const [n, sc, recs] of tblDefs) table(n, sc, recs);
  const spaceOwners = table("BLOCK_RECORD", "AcDbBlockTableRecord", blockNames.map((n) => [[2, n], [70, 0], [280, 1], [281, 0]]));
  add([0, "ENDSEC"], [0, "SECTION"], [2, "BLOCKS"]);
  blockNames.forEach((name, i) => {
    entityHeader("BLOCK", spaceOwners[i], DEFAULT_LAYER);
    add([100, "AcDbBlockBegin"], [2, name], [70, 0], ...pt(0, 0), [3, name], [1, ""]);
    entityHeader("ENDBLK", spaceOwners[i], DEFAULT_LAYER);
    add([100, "AcDbBlockEnd"]);
  });
  add([0, "ENDSEC"], [0, "SECTION"], [2, "ENTITIES"]);
  for (const { kind, layer, tags: body, entityTags } of entities) { entityHeader(kind, spaceOwners[0], layer, entityTags); add(...body); }
  add(
    [0, "ENDSEC"], [0, "SECTION"], [2, "OBJECTS"],
    [0, "DICTIONARY"], [5, rootDict], [330, "0"], [100, "AcDbDictionary"], [281, 1], [3, "ACAD_PLOTSTYLENAME"], [350, plotStyles],
    [0, "ACDBDICTIONARYWDFLT"], [5, plotStyles], [330, rootDict], [100, "AcDbDictionary"], [281, 1], [3, "Normal"], [350, normalPlotStyle], [100, "AcDbDictionaryWithDefault"], [340, normalPlotStyle],
    [0, "ACDBPLACEHOLDER"], [5, normalPlotStyle], [330, plotStyles], [0, "ENDSEC"], [0, "EOF"],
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
  const records: Array<RecordBody & { layer: string }> = [];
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
    records.push({ ...body, layer: canonical });
  }
  for (const id of pending ?? []) skipped_entities.push({ id, reason: "entity not found" });
  return { dxf: writeDocument(records, [...layers.values()], extraLinetypes), entity_count: records.length, skipped_entities };
}

export function exportDxf(entities: readonly Entity[], options?: DxfExportOptions): string {
  return exportDxfSelection(entities, undefined, options).dxf;
}
