import DxfParser from "dxf-parser";
import type {
  IArcEntity, ICircleEntity, IDxf, IEllipseEntity, IEntity,
  ILineEntity, ILwpolylineEntity, IMtextEntity, IPointEntity, ISplineEntity, ITextEntity,
} from "dxf-parser";
import type { NewEntity2D } from "../core/types.js";
import { DEFAULT_LAYER } from "../utils/common.js";
import { ACI_PALETTE } from "./dxfWriter.js";

export type ImportDxfResult = {
  success: boolean;
  error?: string;
  newEntities: NewEntity2D[];
  layerNames: string[];
  layerColors?: Record<string, string>;
  skippedTypes: string[];
  warnings: string[];
  imported: Partial<Record<NewEntity2D["type"], number>>;
};

const toByteHex = (v: number) => Math.round(v).toString(16).padStart(2, "0").toUpperCase();

const ACI_STANDARD_COLORS: Record<number, string> = {
  ...Object.fromEntries(ACI_PALETTE.map(([aci, r, g, b]) => [aci, `#${toByteHex(r)}${toByteHex(g)}${toByteHex(b)}`])),
  10: "#FF0000", 40: "#FFBF00", 50: "#FFFF00", 90: "#00FF00", 130: "#00FFFF", 150: "#007FFF",
  170: "#0000FF", 210: "#FF00FF", 251: "#555555", 252: "#777777", 253: "#999999", 254: "#BBBBBB", 255: "#FFFFFF",
};

const SKIP_TYPES = new Set(["POLYLINE", "3DFACE", "ATTDEF", "DIMENSION", "INSERT", "SOLID", "VERTEX", "SEQEND"]);

const normAngle = (rad: number): number => {
  const a = rad % (Math.PI * 2);
  return a < 0 ? a + Math.PI * 2 : a;
};

const posOr = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;

const finOr = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

export function aciToHex(colorIndex: number | undefined, rgbColor?: number): string | undefined {
  if (typeof rgbColor === "number" && Number.isFinite(rgbColor) && rgbColor >= 0 && rgbColor <= 0xffffff) {
    return `#${Math.round(rgbColor).toString(16).padStart(6, "0").toUpperCase()}`;
  }
  if (typeof colorIndex !== "number" || !Number.isFinite(colorIndex)) return undefined;
  const idx = Math.abs(Math.round(colorIndex));
  if (idx === 0 || idx === 256) return undefined;
  if (ACI_STANDARD_COLORS[idx]) return ACI_STANDARD_COLORS[idx];
  if (idx >= 10 && idx <= 249) {
    const h = (((idx - 10) / 240) * 360) / 60;
    const x = 1 - Math.abs((h % 2) - 1);
    const [r, g, b] =
      h < 1 ? [1, x, 0] : h < 2 ? [x, 1, 0] : h < 3 ? [0, 1, x] : h < 4 ? [0, x, 1] : h < 5 ? [x, 0, 1] : [1, 0, x];
    return `#${toByteHex(r * 255)}${toByteHex(g * 255)}${toByteHex(b * 255)}`;
  }
  return "#FFFFFF";
}

function extractStyleProps(entity: IEntity): Record<string, unknown> | undefined {
  const anyEnt = entity as unknown as Record<string, unknown>;
  const props: Record<string, unknown> = {};
  const hex = aciToHex(
    typeof anyEnt.colorIndex === "number" ? anyEnt.colorIndex : undefined,
    typeof anyEnt.color === "number" ? anyEnt.color : undefined,
  );
  if (hex) props.color = hex;
  if (typeof anyEnt.lineType === "string" && anyEnt.lineType.trim()) props.linetype = anyEnt.lineType.trim();
  if (typeof anyEnt.lineweight === "number" && anyEnt.lineweight > 0) props.lineweight = anyEnt.lineweight / 100;
  return Object.keys(props).length ? props : undefined;
}

function mapLwPolyline(
  entity: ILwpolylineEntity, layer: string, style: Record<string, unknown> | undefined, out: NewEntity2D[], warnings: string[],
): void {
  const verts = entity.vertices;
  if (!verts?.length) { warnings.push("LWPOLYLINE skipped: no vertices"); return; }
  const closed = Boolean(entity.shape);
  const segCount = closed ? verts.length : Math.max(0, verts.length - 1);
  const hasBulge = verts.length >= 2 && verts.slice(0, segCount).some(
    (v) => typeof v.bulge === "number" && Number.isFinite(v.bulge) && Math.abs(v.bulge) > 1e-6,
  );

  if (!hasBulge) {
    const coords: number[] = [];
    for (const v of verts) coords.push(v.x, v.y);
    out.push({ type: "polyline", layer, coords, closed, ...(style ? { properties: style } : {}) } as NewEntity2D);
    return;
  }

  for (let i = 0; i < segCount; i++) {
    const p1 = verts[i], p2 = verts[(i + 1) % verts.length];
    if (![p1.x, p1.y, p2.x, p2.y].every(Number.isFinite)) continue;
    const dx = p2.x - p1.x, dy = p2.y - p1.y, d = Math.hypot(dx, dy);
    if (d <= 1e-9) continue;
    const b = finOr(p1.bulge, 0);
    const halfSin = Math.abs(b) > 1e-6 ? Math.sin(Math.abs(2 * Math.atan(b))) : 0;
    const opt = style ? { properties: { ...style } } : {};
    if (halfSin > 1e-12) {
      const r = d / (2 * halfSin), s = (d * (1 - b * b)) / (4 * b);
      const cx = (p1.x + p2.x) / 2 + s * (-dy / d), cy = (p1.y + p2.y) / 2 + s * (dx / d);
      const a1 = normAngle(Math.atan2(p1.y - cy, p1.x - cx)), a2 = normAngle(Math.atan2(p2.y - cy, p2.x - cx));
      out.push({ type: "arc", layer, coords: [cx, cy, r, b > 0 ? a1 : a2, b > 0 ? a2 : a1], ...opt });
    } else {
      out.push({ type: "line", layer, coords: [p1.x, p1.y, p2.x, p2.y], ...opt });
    }
  }
}

function mapEntity(entity: IEntity, layer: string, out: NewEntity2D[], skipped: string[], warnings: string[]): void {
  if (SKIP_TYPES.has(entity.type)) { skipped.push(entity.type); return; }
  const style = extractStyleProps(entity);
  const opt = style ? { properties: style } : {};

  switch (entity.type) {
    case "LINE": {
      const v = (entity as ILineEntity).vertices;
      if (!v || v.length < 2) { warnings.push("LINE skipped: expected two vertices"); return; }
      out.push({ type: "line", layer, coords: [v[0].x, v[0].y, v[1].x, v[1].y], ...opt });
      return;
    }
    case "CIRCLE": {
      const { center: c, radius: r } = entity as ICircleEntity;
      if (!c || typeof r !== "number" || !Number.isFinite(r)) { warnings.push("CIRCLE skipped: missing center or radius"); return; }
      out.push({ type: "circle", layer, coords: [c.x, c.y, r], ...opt });
      return;
    }
    case "ARC": {
      const { center: c, radius: r, startAngle, endAngle } = entity as IArcEntity;
      if (!c || typeof r !== "number" || !Number.isFinite(r) || typeof startAngle !== "number" || typeof endAngle !== "number") {
        warnings.push("ARC skipped: incomplete geometry"); return;
      }
      out.push({ type: "arc", layer, coords: [c.x, c.y, r, startAngle, endAngle], ...opt });
      return;
    }
    case "POINT": {
      const p = (entity as IPointEntity).position;
      if (!p) { warnings.push("POINT skipped: missing position"); return; }
      out.push({ type: "point", layer, coords: [p.x, p.y], ...opt });
      return;
    }
    case "LWPOLYLINE":
      mapLwPolyline(entity as ILwpolylineEntity, layer, style, out, warnings);
      return;
    case "TEXT":
    case "MTEXT": {
      const isMtext = entity.type === "MTEXT";
      const pt = isMtext ? (entity as IMtextEntity).position : ((entity as ITextEntity).startPoint ?? (entity as ITextEntity).endPoint);
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
        warnings.push(`${entity.type} skipped: missing ${isMtext ? "position" : "startPoint"}`); return;
      }
      const rawText = typeof (entity as ITextEntity | IMtextEntity).text === "string" ? (entity as ITextEntity | IMtextEntity).text : "";
      const content = isMtext
        ? rawText.replace(/\\P/g, "\n").replace(/\\~/g, " ").replace(/\\[A-Za-z][^;]*;/g, "").replace(/[{}]/g, "")
        : rawText;
      const height = posOr(isMtext ? (entity as IMtextEntity).height : (entity as ITextEntity).textHeight, 2.5);
      const rotation = finOr((entity as ITextEntity | IMtextEntity).rotation, 0);
      out.push({
        type: isMtext ? "mtext" : "text",
        layer,
        coords: [pt.x, pt.y],
        properties: { ...(style ?? {}), content, height, ...(isMtext ? { width: posOr((entity as IMtextEntity).width, 50) } : {}), rotation },
      });
      return;
    }
    case "ELLIPSE": {
      const { center: c, majorAxisEndPoint: maj, axisRatio: ratio } = entity as IEllipseEntity;
      if (!c || !maj || ![c.x, c.y, maj.x, maj.y].every(Number.isFinite) || typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) {
        warnings.push("ELLIPSE skipped: incomplete geometry"); return;
      }
      const rx = Math.hypot(maj.x, maj.y), ry = rx * Math.abs(ratio);
      if (rx <= 0 || ry <= 0) { warnings.push("ELLIPSE skipped: degenerate radii"); return; }
      out.push({ type: "ellipse", layer, coords: [c.x, c.y, rx, ry, Math.atan2(maj.y, maj.x)], ...opt });
      return;
    }
    case "SPLINE": {
      const e = entity as ISplineEntity;
      const pts = (e.controlPoints?.length ?? 0) >= 2 ? e.controlPoints : (e.fitPoints?.length ?? 0) >= 2 ? e.fitPoints : undefined;
      if (!pts) { warnings.push("SPLINE skipped: fewer than 2 control/fit points"); return; }
      const coords: number[] = [];
      for (const p of pts) if (Number.isFinite(p.x) && Number.isFinite(p.y)) coords.push(p.x, p.y);
      if (coords.length < 4) { warnings.push("SPLINE skipped: insufficient valid points"); return; }
      out.push({
        type: "spline", layer, coords,
        properties: { ...(style ?? {}), degree: posOr(e.degreeOfSplineCurve, 3), closed: Boolean(e.closed) },
      });
      return;
    }
    default:
      skipped.push(entity.type);
  }
}

export function importDxfToSceneData(dxfText: string): ImportDxfResult {
  const fail = (error: string): ImportDxfResult => ({
    success: false, error, newEntities: [], layerNames: [], layerColors: {}, skippedTypes: [], warnings: [], imported: {},
  });
  if (typeof dxfText !== "string" || !dxfText.length) return fail("DXF input is empty");

  let parsed: IDxf | null;
  try {
    parsed = new (DxfParser as unknown as new () => { parse(source: string): IDxf | null })().parse(dxfText);
  } catch (err) {
    return fail((err instanceof Error ? err.message : String(err)) || "DXF parse failed");
  }
  if (!parsed) return fail("DXF parse returned no data");

  const layerNames: string[] = [];
  const layerSeen = new Set<string>();
  const layerColors: Record<string, string> = {};
  const addLayer = (name: string) => { if (!layerSeen.has(name)) { layerSeen.add(name); layerNames.push(name); } };

  for (const [key, layerObj] of Object.entries(parsed.tables?.layer?.layers ?? {})) {
    const name = typeof layerObj?.name === "string" && layerObj.name.length ? layerObj.name : key;
    addLayer(name);
    const hex = aciToHex(layerObj?.colorIndex, layerObj?.color);
    if (hex) layerColors[name] = hex;
  }

  const newEntities: NewEntity2D[] = [];
  const skippedTypes: string[] = [];
  const warnings: string[] = [];
  for (const entity of parsed.entities ?? []) {
    const layer = typeof entity.layer === "string" && entity.layer.length ? entity.layer : DEFAULT_LAYER;
    addLayer(layer);
    mapEntity(entity, layer, newEntities, skippedTypes, warnings);
  }

  const imported: Partial<Record<NewEntity2D["type"], number>> = {};
  for (const e of newEntities) imported[e.type] = (imported[e.type] ?? 0) + 1;
  return { success: true, newEntities, layerNames, layerColors, skippedTypes, warnings, imported };
}
