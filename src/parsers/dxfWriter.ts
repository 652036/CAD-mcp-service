import type { Entity, Entity2D } from "../core/types.js";
import { is2dEntity } from "../utils/entityKinds.js";

type Tag = readonly [code: number, value: string | number];
type RecordBody = { kind: string; tags: Tag[]; entityTags?: Tag[]; linetype?: string };
type SkippedEntity = { id: string; type?: Entity["type"]; reason: string };

export interface DxfLayerSpec {
  name: string;
  color?: string;
  visible?: boolean;
}

export interface DxfExportOptions {
  layers?: readonly DxfLayerSpec[];
  includeHidden?: boolean;
}

export type DxfExport = {
  dxf: string;
  entity_count: number;
  skipped_entities: SkippedEntity[];
};

const TEXT_STYLE = "Standard";
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const INVALID_LAYER_CHAR = /[<>/\\":;?*|,=`]/;
const deg = (rad: number): number => rad * (180 / Math.PI);
const point = (x: number, y: number, code = 10): Tag[] => [[code, x], [code + 10, y], [code + 20, 0]];

const ACI_PALETTE: Array<[number, number, number, number]> = [
  [1, 255, 0, 0],
  [2, 255, 255, 0],
  [3, 0, 255, 0],
  [4, 0, 255, 255],
  [5, 0, 0, 255],
  [6, 255, 0, 255],
  [7, 255, 255, 255],
  [8, 128, 128, 128],
  [9, 192, 192, 192],
  [30, 255, 127, 0],
  [250, 51, 51, 51],
];

function parseHexRgb(color?: string): [number, number, number] | null {
  if (typeof color !== "string") return null;
  const cleaned = color.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return [
      parseInt(cleaned.slice(0, 2), 16),
      parseInt(cleaned.slice(2, 4), 16),
      parseInt(cleaned.slice(4, 6), 16),
    ];
  }
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    return [
      parseInt(cleaned[0] + cleaned[0], 16),
      parseInt(cleaned[1] + cleaned[1], 16),
      parseInt(cleaned[2] + cleaned[2], 16),
    ];
  }
  return null;
}

function hexToAci(color?: string): number {
  const rgb = parseHexRgb(color);
  if (!rgb) return 7;
  let bestAci = 7;
  let bestDist = Infinity;
  for (const [aci, r, g, b] of ACI_PALETTE) {
    const dist = (rgb[0] - r) ** 2 + (rgb[1] - g) ** 2 + (rgb[2] - b) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      bestAci = aci;
    }
  }
  return bestAci;
}

function hexToTrueColor(color?: string): number | undefined {
  const rgb = parseHexRgb(color);
  if (!rgb) return undefined;
  return (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
}

function extractEntityStyleTags(entity: Entity2D): { entityTags: Tag[]; linetype?: string } {
  const entityTags: Tag[] = [];
  let linetype: string | undefined;
  const color = typeof entity.properties?.color === "string" ? entity.properties.color : undefined;
  if (color) {
    const aci = hexToAci(color);
    const tc = hexToTrueColor(color);
    entityTags.push([62, aci]);
    if (tc !== undefined) {
      entityTags.push([420, tc]);
    }
  }
  const rawLt = typeof entity.properties?.linetype === "string" ? entity.properties.linetype.trim() : "";
  if (rawLt.length > 0 && !CONTROL_CHAR.test(rawLt) && !INVALID_LAYER_CHAR.test(rawLt)) {
    linetype = rawLt;
    entityTags.push([6, rawLt]);
  }
  const lw = typeof entity.properties?.lineweight === "number" ? entity.properties.lineweight : undefined;
  if (lw !== undefined && Number.isFinite(lw) && lw > 0) {
    entityTags.push([370, Math.round(lw * 100)]);
  }
  return { entityTags, linetype };
}

function polyline(coords: readonly number[], closed: boolean): RecordBody {
  const tags: Tag[] = [[100, "AcDbPolyline"], [90, coords.length / 2], [70, closed ? 1 : 0]];
  for (let i = 0; i < coords.length; i += 2) tags.push([10, coords[i]], [20, coords[i + 1]]);
  return { kind: "LWPOLYLINE", tags };
}

function roundedRectanglePolyline(
  x: number,
  y: number,
  w: number,
  h: number,
  rRaw: number,
): RecordBody {
  const r = Math.min(rRaw, w / 2, h / 2);
  // Quarter-circle CCW bulge = tan(pi / 8) = sqrt(2) - 1
  const bulge = Math.SQRT2 - 1;
  const verts: Array<[number, number, number]> = [
    [x + r, y, 0],
    [x + w - r, y, bulge],
    [x + w, y + r, 0],
    [x + w, y + h - r, bulge],
    [x + w - r, y + h, 0],
    [x + r, y + h, bulge],
    [x, y + h - r, 0],
    [x, y + r, bulge],
  ];
  const tags: Tag[] = [[100, "AcDbPolyline"], [90, verts.length], [70, 1]];
  for (const [vx, vy, b] of verts) {
    tags.push([10, vx], [20, vy]);
    if (b !== 0) tags.push([42, b]);
  }
  return { kind: "LWPOLYLINE", tags };
}

function encodeMtextRecord(
  x: number,
  y: number,
  rawText: string,
  height: number,
  width: number,
  rotation = 0,
): RecordBody {
  const normalized = rawText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\n/g, "\\P");
  const tags: Tag[] = [
    [100, "AcDbMText"],
    ...point(x, y),
    [40, height],
    [41, width],
    [71, 1],
    [72, 5],
  ];
  // DXF MTEXT splits long strings into 250-char group 3 chunks + final group 1
  if (normalized.length <= 250) {
    tags.push([1, normalized]);
  } else {
    let offset = 0;
    while (offset + 250 < normalized.length) {
      tags.push([3, normalized.slice(offset, offset + 250)]);
      offset += 250;
    }
    tags.push([1, normalized.slice(offset)]);
  }
  tags.push([7, TEXT_STYLE], [50, rotation]);
  return { kind: "MTEXT", tags };
}

function formatDimensionText(entity: Entity2D): string {
  const c = entity.coords;
  const subtype = typeof entity.properties?.subtype === "string" ? entity.properties.subtype : "dimension";
  if (typeof entity.properties?.text === "string" && entity.properties.text.trim()) {
    return entity.properties.text.trim();
  }
  if ((subtype === "add_linear_dimension" || subtype === "add_aligned_dimension") && c.length >= 4) {
    return `${Number(Math.hypot(c[2] - c[0], c[3] - c[1]).toFixed(2))}`;
  }
  if (subtype === "add_radius_dimension" && typeof entity.properties?.radius === "number") {
    return `R${Number(entity.properties.radius.toFixed(2))}`;
  }
  if (subtype === "add_diameter_dimension" && typeof entity.properties?.radius === "number") {
    return `Ø${Number((entity.properties.radius * 2).toFixed(2))}`;
  }
  if (subtype === "add_angular_dimension" && c.length >= 6) {
    const a1 = Math.atan2(c[3] - c[1], c[2] - c[0]);
    const a2 = Math.atan2(c[5] - c[1], c[4] - c[0]);
    let d = Math.abs(a2 - a1);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return `${((d * 180) / Math.PI).toFixed(1)}°`;
  }
  return subtype;
}

/** A body is one model-space entity. A string explains why the entity cannot be written. */
function encodeEntity(entity: Entity2D): RecordBody | string {
  const coords = entity.coords;
  if (!Array.isArray(coords) || !coords.every(Number.isFinite)) return "invalid coordinates";
  const [x, y, a, b, c] = coords;
  const style = extractEntityStyleTags(entity);
  const attachStyle = (body: RecordBody): RecordBody => ({
    ...body,
    entityTags: style.entityTags.length > 0 ? style.entityTags : undefined,
    linetype: style.linetype,
  });

  switch (entity.type) {
    case "point":
      if (coords.length === 2) {
        return attachStyle({ kind: "POINT", tags: [[100, "AcDbPoint"], ...point(x, y)] });
      }
      break;
    case "line":
      if (coords.length === 4) {
        return attachStyle({ kind: "LINE", tags: [[100, "AcDbLine"], ...point(x, y), ...point(a, b, 11)] });
      }
      break;
    case "circle":
      if (coords.length === 3 && a > 0) {
        return attachStyle({ kind: "CIRCLE", tags: [[100, "AcDbCircle"], ...point(x, y), [40, a]] });
      }
      break;
    case "arc":
      if (coords.length === 5 && a > 0 && Number.isFinite(deg(b)) && Number.isFinite(deg(c))) {
        return attachStyle({
          kind: "ARC",
          tags: [[100, "AcDbCircle"], ...point(x, y), [40, a], [100, "AcDbArc"], [50, deg(b)], [51, deg(c)]],
        });
      }
      break;
    case "rectangle":
      if (coords.length === 4 && a > 0 && b > 0 && Number.isFinite(x + a) && Number.isFinite(y + b)) {
        const cornerRadius =
          typeof entity.properties?.cornerRadius === "number" &&
          Number.isFinite(entity.properties.cornerRadius) &&
          entity.properties.cornerRadius > 0
            ? entity.properties.cornerRadius
            : 0;
        if (cornerRadius > 0) {
          return attachStyle(roundedRectanglePolyline(x, y, a, b, cornerRadius));
        }
        return attachStyle(polyline([x, y, x + a, y, x + a, y + b, x, y + b], true));
      }
      break;
    case "polygon":
    case "polyline":
      // AutoCAD silently adds a duplicate vertex when opening a one-vertex LWPOLYLINE.
      if (coords.length >= 4 && coords.length % 2 === 0) {
        return attachStyle(
          polyline(coords, entity.type === "polyline" ? Boolean(entity.closed) : Boolean(entity.properties?.closed)),
        );
      }
      break;
    case "ellipse": {
      if (coords.length >= 4 && a > 0 && b > 0) {
        const rot = coords.length >= 5 && Number.isFinite(c) ? c : 0;
        // DXF ELLIPSE requires ratio <= 1.0 (minor / major)
        let majorLen = a;
        let minorLen = b;
        let angle = rot;
        if (b > a) {
          majorLen = b;
          minorLen = a;
          angle = rot + Math.PI / 2;
        }
        const mx = majorLen * Math.cos(angle);
        const my = majorLen * Math.sin(angle);
        const ratio = minorLen / majorLen;
        return attachStyle({
          kind: "ELLIPSE",
          tags: [
            [100, "AcDbEllipse"],
            ...point(x, y),
            ...point(mx, my, 11),
            [40, ratio],
            [41, 0],
            [42, Math.PI * 2],
          ],
        });
      }
      break;
    }
    case "spline": {
      if (coords.length >= 4 && coords.length % 2 === 0) {
        const numPts = coords.length / 2;
        const rawDeg =
          typeof entity.properties?.degree === "number" && Number.isFinite(entity.properties.degree)
            ? Math.floor(entity.properties.degree)
            : 3;
        const degree = Math.max(1, Math.min(rawDeg, numPts - 1));
        const closed = Boolean(entity.properties?.closed);
        const knotCount = numPts + degree + 1;
        const knots: number[] = [];
        const interiorCount = knotCount - 2 * (degree + 1);
        for (let i = 0; i <= degree; i++) knots.push(0);
        for (let i = 1; i <= interiorCount; i++) knots.push(i / (interiorCount + 1));
        for (let i = 0; i <= degree; i++) knots.push(1);
        const tags: Tag[] = [
          [100, "AcDbSpline"],
          [70, closed ? 9 : 8],
          [71, degree],
          [72, knots.length],
          [73, numPts],
          [74, 0],
          ...knots.map((k): Tag => [40, k]),
        ];
        for (let i = 0; i < coords.length; i += 2) {
          tags.push(...point(coords[i], coords[i + 1]));
        }
        return attachStyle({ kind: "SPLINE", tags });
      }
      break;
    }
    case "text": {
      const { content, height, rotation = 0 } = entity.properties ?? {};
      if (coords.length !== 2 || typeof height !== "number" || !Number.isFinite(height) || height <= 0 || typeof rotation !== "number" || !Number.isFinite(rotation)) {
        return "invalid single-line text position, height or rotation";
      }
      if (typeof content !== "string" || !content.length || content.length > 255 || CONTROL_CHAR.test(content)) {
        return "TEXT requires 1–255 characters with no line breaks or control characters";
      }
      return attachStyle({
        kind: "TEXT",
        tags: [[100, "AcDbText"], ...point(x, y), [40, height], [1, content], [50, rotation], [7, TEXT_STYLE], [100, "AcDbText"], [73, 0]],
      });
    }
    case "mtext": {
      if (coords.length < 2) return "invalid MTEXT position";
      const content = typeof entity.properties?.content === "string" ? entity.properties.content : "";
      const height =
        typeof entity.properties?.height === "number" && Number.isFinite(entity.properties.height) && entity.properties.height > 0
          ? entity.properties.height
          : 2.5;
      const width =
        typeof entity.properties?.width === "number" && Number.isFinite(entity.properties.width) && entity.properties.width > 0
          ? entity.properties.width
          : 50;
      const rotation =
        typeof entity.properties?.rotation === "number" && Number.isFinite(entity.properties.rotation)
          ? entity.properties.rotation
          : 0;
      return attachStyle(encodeMtextRecord(x, y, content, height, width, rotation));
    }
    case "dimension": {
      if (coords.length < 2) return "invalid dimension coordinates";
      const label = formatDimensionText(entity);
      const px = coords.length >= 4 ? (coords[0] + coords[2]) / 2 : coords[0];
      const py = coords.length >= 4 ? (coords[1] + coords[3]) / 2 : coords[1];
      return attachStyle(encodeMtextRecord(px, py, label, 2.5, 40, 0));
    }
    case "leader":
    case "multileader": {
      if (coords.length >= 4 && coords.length % 2 === 0) {
        return attachStyle(polyline(coords, false));
      }
      break;
    }
    case "table": {
      if (coords.length < 2) return "invalid table position";
      const cells = Array.isArray(entity.properties?.cells)
        ? (entity.properties.cells as unknown[][])
        : [];
      const summary = cells
        .map((row) => (Array.isArray(row) ? row.map((v) => String(v ?? "")).join(" | ") : ""))
        .filter((line) => line.trim().length > 0)
        .join("\n");
      return attachStyle(encodeMtextRecord(x, y, summary || "Table", 2.5, 80, 0));
    }
    case "symbol": {
      if (coords.length < 2) return "invalid symbol position";
      if (entity.properties?.subtype === "add_center_line" && coords.length >= 4) {
        return attachStyle({
          kind: "LINE",
          tags: [[100, "AcDbLine"], ...point(x, y), ...point(a, b, 11)],
        });
      }
      const label = String(
        entity.properties?.roughness ??
          entity.properties?.tolerance ??
          entity.properties?.symbol ??
          entity.properties?.kind ??
          entity.properties?.subtype ??
          "SYM",
      );
      return attachStyle(encodeMtextRecord(x, y, label, 2.5, 40, 0));
    }
    default:
      return "unsupported entity type";
  }
  return "invalid geometry for this entity type";
}

/** Write AC1024 records with consistent symbol tables, handles and ownership. */
function writeDocument(
  entities: readonly (RecordBody & { layer: string })[],
  layers: readonly DxfLayerSpec[],
  extraLinetypes: readonly string[],
): string {
  const tags: Tag[] = [];
  let nextHandle = 1;
  const handle = () => (nextHandle++).toString(16).toUpperCase();
  const add = (...entries: Tag[]) => { tags.push(...entries); };
  const startSection = (name: string) => add([0, "SECTION"], [2, name]);
  const endSection = () => add([0, "ENDSEC"]);
  const table = (name: string, subclass: string, records: Tag[][]): string[] => {
    const owner = handle();
    add([0, "TABLE"], [2, name], [5, owner], [330, "0"], [100, "AcDbSymbolTable"], [70, records.length]);
    if (name === "DIMSTYLE") add([100, "AcDbDimStyleTable"], [71, 0]);
    const handles = records.map((record) => {
      const id = handle();
      add([0, name], [5, id], [330, owner], [100, "AcDbSymbolTableRecord"], [100, subclass], ...record);
      return id;
    });
    add([0, "ENDTAB"]);
    return handles;
  };
  const rootDictionary = handle();
  const plotStyles = handle();
  const normalPlotStyle = handle();
  const blockNames = ["*Model_Space", "*Paper_Space"];
  const entityHeader = (type: string, owner: string, layer: string, extra?: Tag[]) => {
    add([0, type], [5, handle()], [330, owner], [100, "AcDbEntity"], [8, layer]);
    if (extra && extra.length > 0) add(...extra);
  };

  const ltypeNames = ["ByBlock", "ByLayer", "Continuous"];
  const ltypeSeen = new Set(ltypeNames.map((n) => n.toUpperCase()));
  for (const lt of extraLinetypes) {
    if (!ltypeSeen.has(lt.toUpperCase())) {
      ltypeSeen.add(lt.toUpperCase());
      ltypeNames.push(lt);
    }
  }

  startSection("TABLES");
  table("VPORT", "AcDbViewportTableRecord", []);
  table(
    "LTYPE",
    "AcDbLinetypeTableRecord",
    ltypeNames.map((name) => [
      [2, name],
      [70, 0],
      [3, name === "Continuous" ? "Solid line" : name],
      [72, 65],
      [73, 0],
      [40, 0],
    ]),
  );
  table(
    "LAYER",
    "AcDbLayerTableRecord",
    layers.map((layer) => {
      const aci = hexToAci(layer.color);
      const signedAci = layer.visible === false ? -aci : aci;
      const tc = hexToTrueColor(layer.color);
      const rec: Tag[] = [
        [2, layer.name],
        [70, 0],
        [62, signedAci],
        ...(tc !== undefined ? ([[420, tc]] as Tag[]) : []),
        [6, "Continuous"],
        [370, -3],
        [390, normalPlotStyle],
      ];
      return rec;
    }),
  );
  table("STYLE", "AcDbTextStyleTableRecord", [[[2, TEXT_STYLE], [70, 0], [40, 0], [41, 1], [50, 0], [71, 0], [42, 2.5], [3, "arial.ttf"], [4, ""]]]);
  table("VIEW", "AcDbViewTableRecord", []);
  table("UCS", "AcDbUCSTableRecord", []);
  table("APPID", "AcDbRegAppTableRecord", [[[2, "ACAD"], [70, 0]]]);
  table("DIMSTYLE", "AcDbDimStyleTableRecord", []);
  const spaceOwners = table("BLOCK_RECORD", "AcDbBlockTableRecord", blockNames.map((name) => [[2, name], [70, 0], [280, 1], [281, 0]]));
  endSection();

  startSection("BLOCKS");
  for (let i = 0; i < blockNames.length; i++) {
    const name = blockNames[i];
    const owner = spaceOwners[i];
    entityHeader("BLOCK", owner, "0");
    add([100, "AcDbBlockBegin"], [2, name], [70, 0], ...point(0, 0), [3, name], [1, ""]);
    entityHeader("ENDBLK", owner, "0");
    add([100, "AcDbBlockEnd"]);
  }
  endSection();

  startSection("ENTITIES");
  for (const { kind, layer, tags: body, entityTags } of entities) {
    entityHeader(kind, spaceOwners[0], layer, entityTags);
    for (const tag of body) tags.push(tag);
  }
  endSection();

  startSection("OBJECTS");
  add([0, "DICTIONARY"], [5, rootDictionary], [330, "0"], [100, "AcDbDictionary"], [281, 1], [3, "ACAD_PLOTSTYLENAME"], [350, plotStyles]);
  add([0, "ACDBDICTIONARYWDFLT"], [5, plotStyles], [330, rootDictionary], [100, "AcDbDictionary"], [281, 1], [3, "Normal"], [350, normalPlotStyle], [100, "AcDbDictionaryWithDefault"], [340, normalPlotStyle]);
  add([0, "ACDBPLACEHOLDER"], [5, normalPlotStyle], [330, plotStyles]);
  endSection();
  add([0, "EOF"]);
  const header: Tag[] = [
    [0, "SECTION"], [2, "HEADER"], [9, "$ACADVER"], [1, "AC1024"],
    [9, "$HANDSEED"], [5, handle()], [9, "$INSUNITS"], [70, 4],
    [9, "$MEASUREMENT"], [70, 1], [0, "ENDSEC"],
  ];
  return header.concat(tags).map(([code, value]) => `${code}\r\n${value}\r\n`).join("");
}

/** Default export includes 2D entities only. Explicit selections report every omitted ID. */
export function exportDxfSelection(
  entities: readonly Entity[],
  entityIds?: readonly string[],
  options?: DxfExportOptions,
): DxfExport {
  const pending = entityIds?.length ? new Set(entityIds) : undefined;
  const includeHidden = options?.includeHidden === true;
  const layerMetaByUpper = new Map<string, DxfLayerSpec>();
  const hiddenLayersUpper = new Set<string>();
  for (const layerSpec of options?.layers ?? []) {
    const key = layerSpec.name.toUpperCase();
    layerMetaByUpper.set(key, layerSpec);
    if (layerSpec.visible === false) {
      hiddenLayersUpper.add(key);
    }
  }

  const records: Array<RecordBody & { layer: string }> = [];
  const layers = new Map<string, DxfLayerSpec>([
    ["0", layerMetaByUpper.get("0") ?? { name: "0", visible: true }],
  ]);
  const extraLinetypes: string[] = [];
  const skipped_entities: SkippedEntity[] = [];

  for (const entity of entities) {
    if (pending ? !pending.delete(entity.id) : !is2dEntity(entity)) continue;
    const layer = entity.layer ?? "0";
    const key = layer.toUpperCase();
    if (!includeHidden && hiddenLayersUpper.has(key)) {
      if (pending) {
        skipped_entities.push({ id: entity.id, type: entity.type, reason: "entity is on a hidden layer" });
      }
      continue;
    }
    const body = !is2dEntity(entity) ? "unsupported entity type" :
      !layer.trim() || layer.length > 255 || CONTROL_CHAR.test(layer) || INVALID_LAYER_CHAR.test(layer) ?
        "invalid DXF layer name" : encodeEntity(entity);
    if (typeof body === "string") {
      skipped_entities.push({ id: entity.id, type: entity.type, reason: body });
      continue;
    }
    const meta = layerMetaByUpper.get(key);
    const canonical = layers.get(key)?.name ?? meta?.name ?? layer;
    if (!layers.has(key)) {
      layers.set(key, {
        name: canonical,
        color: meta?.color,
        visible: meta?.visible ?? true,
      });
    }
    if (body.linetype) {
      extraLinetypes.push(body.linetype);
    }
    records.push({ ...body, layer: canonical });
  }
  for (const id of pending ?? []) skipped_entities.push({ id, reason: "entity not found" });
  return {
    dxf: writeDocument(records, [...layers.values()], extraLinetypes),
    entity_count: records.length,
    skipped_entities,
  };
}

/** Convenience DXF string exporter accepting optional layer metadata and hidden-layer toggle. */
export function exportDxf(
  entities: readonly Entity[],
  options?: DxfExportOptions,
): string {
  return exportDxfSelection(entities, undefined, options).dxf;
}
