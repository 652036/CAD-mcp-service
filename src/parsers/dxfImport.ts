import DxfParser from "dxf-parser";
import type {
  IDxf,
  IArcEntity,
  ICircleEntity,
  IEllipseEntity,
  IEntity,
  ILwpolylineEntity,
  ILineEntity,
  IMtextEntity,
  IPointEntity,
  ISplineEntity,
  ITextEntity,
} from "dxf-parser";
import type { NewEntity2D } from "../core/types.js";

export type ImportDxfResult = {
  success: boolean;
  error?: string;
  newEntities: NewEntity2D[];
  layerNames: string[];
  /** Optional map of layer name -> `#RRGGBB` color extracted from DXF TABLES/LAYER. */
  layerColors?: Record<string, string>;
  skippedTypes: string[];
  warnings: string[];
  /** Counts by entity type for tooling (e.g. import_dxf). */
  imported: Partial<Record<NewEntity2D["type"], number>>;
};

const ACI_STANDARD_COLORS: Record<number, string> = {
  1: "#FF0000",
  2: "#FFFF00",
  3: "#00FF00",
  4: "#00FFFF",
  5: "#0000FF",
  6: "#FF00FF",
  7: "#FFFFFF",
  8: "#808080",
  9: "#C0C0C0",
  10: "#FF0000",
  30: "#FF7F00",
  40: "#FFBF00",
  50: "#FFFF00",
  90: "#00FF00",
  130: "#00FFFF",
  150: "#007FFF",
  170: "#0000FF",
  210: "#FF00FF",
  250: "#333333",
  251: "#555555",
  252: "#777777",
  253: "#999999",
  254: "#BBBBBB",
  255: "#FFFFFF",
};

function rgbIntToHex(color: number): string | undefined {
  if (!Number.isFinite(color) || color < 0 || color > 0xffffff) {
    return undefined;
  }
  return `#${Math.round(color).toString(16).padStart(6, "0").toUpperCase()}`;
}

export function aciToHex(colorIndex: number | undefined, rgbColor?: number): string | undefined {
  if (typeof rgbColor === "number" && Number.isFinite(rgbColor) && rgbColor >= 0 && rgbColor <= 0xffffff) {
    return rgbIntToHex(rgbColor);
  }
  if (typeof colorIndex !== "number" || !Number.isFinite(colorIndex)) {
    return undefined;
  }
  const idx = Math.abs(Math.round(colorIndex));
  if (idx === 0 || idx === 256) return undefined; // ByBlock / ByLayer
  if (ACI_STANDARD_COLORS[idx]) {
    return ACI_STANDARD_COLORS[idx];
  }
  // Fallback deterministic hue mapping for extended ACI 10..249
  if (idx >= 10 && idx <= 249) {
    const hue = ((idx - 10) / 240) * 360;
    const h = hue / 60;
    const x = 1 - Math.abs((h % 2) - 1);
    let r = 0, g = 0, b = 0;
    if (h < 1) { r = 1; g = x; }
    else if (h < 2) { r = x; g = 1; }
    else if (h < 3) { g = 1; b = x; }
    else if (h < 4) { g = x; b = 1; }
    else if (h < 5) { r = x; b = 1; }
    else { r = 1; b = x; }
    const toHex = (v: number) => Math.round(v * 255).toString(16).padStart(2, "0").toUpperCase();
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }
  return "#FFFFFF";
}

function cleanMtextFormatting(raw: string): string {
  return raw
    .replace(/\\P/g, "\n")
    .replace(/\\~/g, " ")
    .replace(/\\[A-Za-z][^;]*;/g, "")
    .replace(/[{}]/g, "");
}

function countByType(
  entities: NewEntity2D[],
): Partial<Record<NewEntity2D["type"], number>> {
  const out: Partial<Record<NewEntity2D["type"], number>> = {};
  for (const e of entities) {
    out[e.type] = (out[e.type] ?? 0) + 1;
  }
  return out;
}

const SKIP_TYPES = new Set<string>([
  "POLYLINE",
  "3DFACE",
  "ATTDEF",
  "DIMENSION",
  "INSERT",
  "SOLID",
  "VERTEX",
  "SEQEND",
]);

function layerName(entity: IEntity): string {
  const raw = entity.layer;
  return typeof raw === "string" && raw.length > 0 ? raw : "0";
}

function pushUniqueLayer(order: string[], seen: Set<string>, name: string): void {
  if (!seen.has(name)) {
    seen.add(name);
    order.push(name);
  }
}

function extractEntityStyleProps(entity: IEntity): Record<string, unknown> | undefined {
  const props: Record<string, unknown> = {};
  const anyEnt = entity as unknown as Record<string, unknown>;
  const hex = aciToHex(
    typeof anyEnt.colorIndex === "number" ? anyEnt.colorIndex : undefined,
    typeof anyEnt.color === "number" ? anyEnt.color : undefined,
  );
  if (hex) props.color = hex;
  if (typeof anyEnt.lineType === "string" && anyEnt.lineType.trim().length > 0) {
    props.linetype = anyEnt.lineType.trim();
  }
  if (typeof anyEnt.lineweight === "number" && anyEnt.lineweight > 0) {
    props.lineweight = anyEnt.lineweight / 100;
  }
  return Object.keys(props).length > 0 ? props : undefined;
}

function isLine(e: IEntity): e is ILineEntity {
  return e.type === "LINE";
}

function isCircle(e: IEntity): e is ICircleEntity {
  return e.type === "CIRCLE";
}

function isArc(e: IEntity): e is IArcEntity {
  return e.type === "ARC";
}

function isPoint(e: IEntity): e is IPointEntity {
  return e.type === "POINT";
}

function isLwPolyline(e: IEntity): e is ILwpolylineEntity {
  return e.type === "LWPOLYLINE";
}

function isText(e: IEntity): e is ITextEntity {
  return e.type === "TEXT";
}

function isMtext(e: IEntity): e is IMtextEntity {
  return e.type === "MTEXT";
}

function isEllipse(e: IEntity): e is IEllipseEntity {
  return e.type === "ELLIPSE";
}

function isSpline(e: IEntity): e is ISplineEntity {
  return e.type === "SPLINE";
}

function mapEntity(
  entity: IEntity,
  layer: string,
  newEntities: NewEntity2D[],
  skippedTypes: string[],
  warnings: string[],
): void {
  if (SKIP_TYPES.has(entity.type)) {
    skippedTypes.push(entity.type);
    return;
  }

  const styleProps = extractEntityStyleProps(entity);

  if (isLine(entity)) {
    const v = entity.vertices;
    if (!v || v.length < 2) {
      warnings.push("LINE skipped: expected two vertices");
      return;
    }
    const a = v[0];
    const b = v[1];
    newEntities.push({
      type: "line",
      layer,
      coords: [a.x, a.y, b.x, b.y],
      ...(styleProps ? { properties: styleProps } : {}),
    });
    return;
  }

  if (isCircle(entity)) {
    const c = entity.center;
    const r = entity.radius;
    if (!c || typeof r !== "number" || !Number.isFinite(r)) {
      warnings.push("CIRCLE skipped: missing center or radius");
      return;
    }
    newEntities.push({
      type: "circle",
      layer,
      coords: [c.x, c.y, r],
      ...(styleProps ? { properties: styleProps } : {}),
    });
    return;
  }

  if (isArc(entity)) {
    const c = entity.center;
    const r = entity.radius;
    if (
      !c ||
      typeof r !== "number" ||
      !Number.isFinite(r) ||
      typeof entity.startAngle !== "number" ||
      typeof entity.endAngle !== "number"
    ) {
      warnings.push("ARC skipped: incomplete geometry");
      return;
    }
    newEntities.push({
      type: "arc",
      layer,
      coords: [c.x, c.y, r, entity.startAngle, entity.endAngle],
      ...(styleProps ? { properties: styleProps } : {}),
    });
    return;
  }

  if (isPoint(entity)) {
    const p = entity.position;
    if (!p) {
      warnings.push("POINT skipped: missing position");
      return;
    }
    newEntities.push({
      type: "point",
      layer,
      coords: [p.x, p.y],
      ...(styleProps ? { properties: styleProps } : {}),
    });
    return;
  }

  if (isLwPolyline(entity)) {
    const verts = entity.vertices;
    if (!verts?.length) {
      warnings.push("LWPOLYLINE skipped: no vertices");
      return;
    }
    const closed = Boolean(entity.shape);
    const segCount = closed ? verts.length : Math.max(0, verts.length - 1);
    let hasActiveBulge = false;
    for (let i = 0; i < segCount; i++) {
      const b = verts[i].bulge;
      if (typeof b === "number" && Number.isFinite(b) && Math.abs(b) > 1e-6) {
        hasActiveBulge = true;
        break;
      }
    }
    if (hasActiveBulge && verts.length >= 2) {
      const normAngle = (rad: number): number => {
        let a = rad % (Math.PI * 2);
        if (a < 0) a += Math.PI * 2;
        return a;
      };
      for (let i = 0; i < segCount; i++) {
        const p1 = verts[i];
        const p2 = verts[(i + 1) % verts.length];
        if (
          !Number.isFinite(p1.x) ||
          !Number.isFinite(p1.y) ||
          !Number.isFinite(p2.x) ||
          !Number.isFinite(p2.y)
        ) {
          continue;
        }
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const d = Math.hypot(dx, dy);
        if (d <= 1e-9) continue;

        const b = typeof p1.bulge === "number" && Number.isFinite(p1.bulge) ? p1.bulge : 0;
        if (Math.abs(b) > 1e-6) {
          const theta = 4 * Math.atan(b);
          const halfSin = Math.sin(Math.abs(theta) / 2);
          if (halfSin > 1e-12) {
            const r = d / (2 * halfSin);
            // Signed normal offset from chord midpoint along left unit normal (-dy/d, dx/d)
            const s = (d * (1 - b * b)) / (4 * b);
            const nx = -dy / d;
            const ny = dx / d;
            const cx = (p1.x + p2.x) / 2 + s * nx;
            const cy = (p1.y + p2.y) / 2 + s * ny;
            const a1 = normAngle(Math.atan2(p1.y - cy, p1.x - cx));
            const a2 = normAngle(Math.atan2(p2.y - cy, p2.x - cx));
            // Internal arc always sweeps CCW from startAngle to endAngle
            const startAngle = b > 0 ? a1 : a2;
            const endAngle = b > 0 ? a2 : a1;
            newEntities.push({
              type: "arc",
              layer,
              coords: [cx, cy, r, startAngle, endAngle],
              ...(styleProps ? { properties: { ...styleProps } } : {}),
            });
            continue;
          }
        }
        newEntities.push({
          type: "line",
          layer,
          coords: [p1.x, p1.y, p2.x, p2.y],
          ...(styleProps ? { properties: { ...styleProps } } : {}),
        });
      }
      return;
    }
    const coords: number[] = [];
    for (const v of verts) {
      coords.push(v.x, v.y);
    }
    newEntities.push({
      type: "polyline",
      layer,
      coords,
      closed,
      ...(styleProps ? { properties: styleProps } : {}),
    } as NewEntity2D);
    return;
  }

  if (isText(entity)) {
    const pt = entity.startPoint ?? entity.endPoint;
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      warnings.push("TEXT skipped: missing startPoint");
      return;
    }
    const content = typeof entity.text === "string" ? entity.text : "";
    const height =
      typeof entity.textHeight === "number" && Number.isFinite(entity.textHeight) && entity.textHeight > 0
        ? entity.textHeight
        : 2.5;
    const rotation =
      typeof entity.rotation === "number" && Number.isFinite(entity.rotation)
        ? entity.rotation
        : 0;
    newEntities.push({
      type: "text",
      layer,
      coords: [pt.x, pt.y],
      properties: {
        ...(styleProps ?? {}),
        content,
        height,
        rotation,
      },
    });
    return;
  }

  if (isMtext(entity)) {
    const pt = entity.position;
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      warnings.push("MTEXT skipped: missing position");
      return;
    }
    const content = typeof entity.text === "string" ? cleanMtextFormatting(entity.text) : "";
    const height =
      typeof entity.height === "number" && Number.isFinite(entity.height) && entity.height > 0
        ? entity.height
        : 2.5;
    const width =
      typeof entity.width === "number" && Number.isFinite(entity.width) && entity.width > 0
        ? entity.width
        : 50;
    const rotation =
      typeof entity.rotation === "number" && Number.isFinite(entity.rotation)
        ? entity.rotation
        : 0;
    newEntities.push({
      type: "mtext",
      layer,
      coords: [pt.x, pt.y],
      properties: {
        ...(styleProps ?? {}),
        content,
        height,
        width,
        rotation,
      },
    });
    return;
  }

  if (isEllipse(entity)) {
    const c = entity.center;
    const maj = entity.majorAxisEndPoint;
    const ratio = entity.axisRatio;
    if (
      !c ||
      !maj ||
      !Number.isFinite(c.x) ||
      !Number.isFinite(c.y) ||
      !Number.isFinite(maj.x) ||
      !Number.isFinite(maj.y) ||
      typeof ratio !== "number" ||
      !Number.isFinite(ratio) ||
      ratio <= 0
    ) {
      warnings.push("ELLIPSE skipped: incomplete geometry");
      return;
    }
    const rx = Math.hypot(maj.x, maj.y);
    const ry = rx * Math.abs(ratio);
    const rotation = Math.atan2(maj.y, maj.x);
    if (rx <= 0 || ry <= 0) {
      warnings.push("ELLIPSE skipped: degenerate radii");
      return;
    }
    newEntities.push({
      type: "ellipse",
      layer,
      coords: [c.x, c.y, rx, ry, rotation],
      ...(styleProps ? { properties: styleProps } : {}),
    });
    return;
  }

  if (isSpline(entity)) {
    const pts =
      entity.controlPoints && entity.controlPoints.length >= 2
        ? entity.controlPoints
        : entity.fitPoints && entity.fitPoints.length >= 2
          ? entity.fitPoints
          : undefined;
    if (!pts) {
      warnings.push("SPLINE skipped: fewer than 2 control/fit points");
      return;
    }
    const coords: number[] = [];
    for (const p of pts) {
      if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
        coords.push(p.x, p.y);
      }
    }
    if (coords.length < 4) {
      warnings.push("SPLINE skipped: insufficient valid points");
      return;
    }
    newEntities.push({
      type: "spline",
      layer,
      coords,
      properties: {
        ...(styleProps ?? {}),
        degree:
          typeof entity.degreeOfSplineCurve === "number" && entity.degreeOfSplineCurve > 0
            ? entity.degreeOfSplineCurve
            : 3,
        closed: Boolean(entity.closed),
      },
    });
    return;
  }

  skippedTypes.push(entity.type);
}

type DxfParserCtor = new () => {
  parse(source: string): IDxf | null;
};

/**
 * Parse DXF text into 2D scene entities (LINE, CIRCLE, ARC, POINT, LWPOLYLINE,
 * TEXT, MTEXT, ELLIPSE, SPLINE) and extract TABLES/LAYER ACI colors.
 */
export function importDxfToSceneData(dxfText: string): ImportDxfResult {
  const empty = (): ImportDxfResult => ({
    success: false,
    error: undefined,
    newEntities: [],
    layerNames: [],
    layerColors: {},
    skippedTypes: [],
    warnings: [],
    imported: {},
  });

  if (typeof dxfText !== "string" || dxfText.length === 0) {
    return { ...empty(), error: "DXF input is empty" };
  }

  let parsed: IDxf | null;
  try {
    const Parser = DxfParser as unknown as DxfParserCtor;
    parsed = new Parser().parse(dxfText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...empty(), error: message || "DXF parse failed" };
  }

  if (parsed == null) {
    return { ...empty(), error: "DXF parse returned no data" };
  }

  const entities = parsed.entities ?? [];
  const layerOrder: string[] = [];
  const layerSeen = new Set<string>();
  const layerColors: Record<string, string> = {};
  const newEntities: NewEntity2D[] = [];
  const skippedTypes: string[] = [];
  const warnings: string[] = [];

  // Extract layers and ACI colors from TABLES/LAYER
  const tableLayers = parsed.tables?.layer?.layers;
  if (tableLayers && typeof tableLayers === "object") {
    for (const [key, layerObj] of Object.entries(tableLayers)) {
      const name = typeof layerObj?.name === "string" && layerObj.name.length > 0 ? layerObj.name : key;
      pushUniqueLayer(layerOrder, layerSeen, name);
      const hex = aciToHex(layerObj?.colorIndex, layerObj?.color);
      if (hex) {
        layerColors[name] = hex;
      }
    }
  }

  for (const entity of entities) {
    const layer = layerName(entity);
    pushUniqueLayer(layerOrder, layerSeen, layer);
    mapEntity(entity, layer, newEntities, skippedTypes, warnings);
  }

  return {
    success: true,
    newEntities,
    layerNames: layerOrder,
    layerColors,
    skippedTypes,
    warnings,
    imported: countByType(newEntities),
  };
}
