import type { Entity2D } from "../../core/types.js";
import { DEFAULT_LAYER, escapeXml, FONT_FAMILY } from "../../utils/common.js";
import {
  assertTableSvgOutputBudget,
  estimateTableSvgOutputBytes,
  TABLE_RENDER_LIMITS,
  tableCellText,
  validateTableLayout,
  type ValidatedTableLayout,
} from "../../utils/tableLimits.js";

const TWO_PI = Math.PI * 2;

interface ResolvedArcAngles {
  startAngle: number;
  endAngle: number;
  sweep: number;
}

function resolveArcAngles(startAngle: number, endAngle: number, allowZeroSweep = false): ResolvedArcAngles | null {
  if (!Number.isFinite(startAngle) || !Number.isFinite(endAngle)) return null;
  const startRemainder = startAngle % TWO_PI;
  const endRemainder = endAngle % TWO_PI;
  const normalizedStart = startRemainder < 0 ? startRemainder + TWO_PI : startRemainder;
  const normalizedEnd = endRemainder < 0 ? endRemainder + TWO_PI : endRemainder;
  const rawSweep = endAngle - startAngle;
  if (allowZeroSweep && Math.abs(rawSweep) <= 1e-12) {
    return { startAngle: normalizedStart, endAngle: normalizedStart, sweep: 0 };
  }
  let sweep: number;
  if (Number.isFinite(rawSweep)) {
    const mod = ((rawSweep % TWO_PI) + TWO_PI) % TWO_PI;
    sweep = mod <= 1e-12 ? TWO_PI : mod;
  } else {
    const mod = (((normalizedEnd - normalizedStart) % TWO_PI) + TWO_PI) % TWO_PI;
    sweep = mod <= 1e-12 ? TWO_PI : mod;
  }
  const resolvedEnd = normalizedStart + sweep;
  if (
    !Number.isFinite(normalizedStart) || !Number.isFinite(normalizedEnd) ||
    !Number.isFinite(sweep) || !Number.isFinite(resolvedEnd) ||
    sweep <= 0 || sweep > TWO_PI
  ) {
    return null;
  }
  return { startAngle: normalizedStart, endAngle: resolvedEnd, sweep };
}

export interface BBox { minX: number; minY: number; maxX: number; maxY: number; }
export interface SvgRenderOptions {
  visualStyle?: string;
  viewportBounds?: BBox;
  layerColors?: ReadonlyMap<string, string> | Record<string, string>;
}

const DASH_MAP: Record<string, string> = {
  dashed: "4 2", hidden: "4 2", center: "6 2 1.5 2", dashdot: "6 2 1.5 2", dotted: "1 2", dot: "1 2",
};

const posNum = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);
const finNum = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb);

const svgLine = (x1: number, y1: number, x2: number, y2: number, stroke: string, sw: number, extra = "") =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${extra}/>`;

const svgRect = (x: number, y: number, w: number, h: number, fill: string, stroke: string, sw: number, extra = "") =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${extra}/>`;

const svgText = (x: number, y: number, size: number, fill: string, body: string, extra = "") =>
  `<text x="${x}" y="${y}" font-family="${FONT_FAMILY}" font-size="${size}" fill="${escapeXml(fill)}"${extra}>${body}</text>`;

function coordsToPointString(coords: readonly number[], yFlip: (y: number) => number): string {
  const parts: string[] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) parts.push(`${coords[i]},${yFlip(coords[i + 1])}`);
  return parts.join(" ");
}

const WHITE_STROKE = /^(#fff(fff)?|white)$/i;

function resolveStrokeColor(e: Entity2D, options?: SvgRenderOptions): string {
  const raw =
    typeof e.properties?.color === "string" && e.properties.color.trim()
      ? e.properties.color.trim()
      : (() => {
          const lc = options?.layerColors, key = e.layer ?? DEFAULT_LAYER;
          const c = lc instanceof Map ? lc.get(key) : (lc as Record<string, string> | undefined)?.[key];
          return typeof c === "string" && c.trim() ? c.trim() : "#222";
        })();
  // AutoCAD ACI 7 (#FFFFFF) adapts to dark ink on white paper/SVG backgrounds
  return WHITE_STROKE.test(raw) ? "#111111" : raw;
}

function resolveDashArray(e: Entity2D): string | undefined {
  const lt = typeof e.properties?.linetype === "string" ? e.properties.linetype.toLowerCase() : "";
  return DASH_MAP[lt] ?? (e.properties?.kind === "coordinate_grid" ? "3 3" : undefined);
}

function resolveFill(e: Entity2D, visualStyle: string | undefined, strokeColor: string): string {
  if (typeof e.properties?.fill === "string" && e.properties.fill.trim()) return e.properties.fill.trim();
  const style = (visualStyle ?? "").toLowerCase();
  if (style === "shaded" || style === "realistic" || style === "conceptual") {
    return strokeColor === "#222" ? "rgba(70,130,180,0.16)" : "rgba(70,130,180,0.12)";
  }
  return style === "hidden" ? "#ffffff" : "none";
}

export interface TableRenderBudgetUsage {
  logicalCells: number;
  renderedPrimitives: number;
  estimatedSvgBytes: number;
}

export interface TableRenderBudgetLimits {
  maxLogicalCells: number;
  maxRenderedPrimitives: number;
  maxSvgBytes: number;
}

export function validateTableRenderBudgets(
  entities: readonly Entity2D[],
  options?: SvgRenderOptions,
  usage: TableRenderBudgetUsage = { logicalCells: 0, renderedPrimitives: 0, estimatedSvgBytes: 0 },
  limits: TableRenderBudgetLimits = TABLE_RENDER_LIMITS,
): TableRenderBudgetUsage {
  for (const entity of entities) {
    if (entity.type !== "table") continue;
    const layout = validateTableLayout(entity.properties);
    const strokeColor = resolveStrokeColor(entity, options);
    assertTableSvgOutputBudget(layout, [strokeColor]);
    usage.logicalCells += layout.rows * layout.cols;
    usage.renderedPrimitives += layout.renderedPrimitives;
    usage.estimatedSvgBytes += estimateTableSvgOutputBytes(layout, [strokeColor]);
    if (usage.logicalCells > limits.maxLogicalCells) {
      throw new Error(`Invalid table preview: logical cell count must not exceed ${limits.maxLogicalCells}`);
    }
    if (usage.renderedPrimitives > limits.maxRenderedPrimitives) {
      throw new Error(`Invalid table preview: rendered primitive count must not exceed ${limits.maxRenderedPrimitives}`);
    }
    if (usage.estimatedSvgBytes > limits.maxSvgBytes) {
      throw new Error(`Invalid table preview: estimated SVG output must not exceed ${limits.maxSvgBytes} bytes`);
    }
  }
  return usage;
}

export function validateAggregateTableRenderBudgets(
  entityGroups: Iterable<readonly Entity2D[]>,
  options?: SvgRenderOptions,
  limits: TableRenderBudgetLimits = TABLE_RENDER_LIMITS,
): TableRenderBudgetUsage {
  const usage: TableRenderBudgetUsage = { logicalCells: 0, renderedPrimitives: 0, estimatedSvgBytes: 0 };
  for (const entities of entityGroups) {
    validateTableRenderBudgets(entities, options, usage, limits);
  }
  return usage;
}

function getTableLayout(e: Entity2D, defaultFs: number): {
  rows: number; cols: number; colW: number; rowH: number;
  cells: readonly (readonly unknown[])[];
  safety: ValidatedTableLayout;
} {
  const safety = validateTableLayout(e.properties);
  const { rows, cols, cells, maxChars } = safety;
  return {
    rows, cols, cells, safety,
    colW: posNum(e.properties?.colWidth, Math.max(18, Math.min(60, defaultFs * (maxChars * 0.7 + 2)))),
    rowH: posNum(e.properties?.rowHeight, Math.max(7, defaultFs * 2.1)),
  };
}

function extractPoint(obj: unknown): [number, number] | null {
  if (!obj || typeof obj !== "object") return null;
  const { x, y } = obj as { x?: unknown; y?: unknown };
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

export function computeBBox(entities: readonly Entity2D[]): BBox | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const add = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  const addPairs = (c: readonly number[]) => { for (let i = 0; i + 1 < c.length; i += 2) add(c[i], c[i + 1]); };

  for (const e of entities) {
    const c = e.coords;
    switch (e.type) {
      case "circle":
        if (c.length >= 3) { const r = Math.abs(c[2]); add(c[0] - r, c[1] - r); add(c[0] + r, c[1] + r); }
        break;
      case "arc":
        if (c.length >= 5) {
          const [cx, cy, rRaw] = c, r = Math.abs(rRaw);
          const angles = resolveArcAngles(c[3], c[4], true);
          if (!angles) break;
          add(cx + r * Math.cos(angles.startAngle), cy + r * Math.sin(angles.startAngle));
          add(cx + r * Math.cos(angles.endAngle), cy + r * Math.sin(angles.endAngle));
          if (angles.sweep > 1e-12) {
            for (const ca of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
              const off = (((ca - angles.startAngle) % TWO_PI) + TWO_PI) % TWO_PI;
              if (off <= angles.sweep + 1e-7 || TWO_PI - off <= 1e-7) {
                add(cx + r * Math.cos(ca), cy + r * Math.sin(ca));
              }
            }
          }
        }
        break;
      case "ellipse":
        if (c.length >= 4) {
          const rx = Math.abs(c[2]), ry = Math.abs(c[3]), rot = c.length >= 5 && Number.isFinite(c[4]) ? c[4] : 0;
          const cos = Math.cos(rot), sin = Math.sin(rot);
          const hx = Math.hypot(rx * cos, ry * sin), hy = Math.hypot(rx * sin, ry * cos);
          add(c[0] - hx, c[1] - hy); add(c[0] + hx, c[1] + hy);
        }
        break;
      case "rectangle":
        if (c.length >= 4) { add(c[0], c[1]); add(c[0] + c[2], c[1] + c[3]); }
        break;
      case "text":
      case "mtext":
        if (c.length >= 2) {
          const lines = String(e.properties?.content ?? "").split(/\r?\n/), h = posNum(e.properties?.height, 4);
          const estW = posNum(e.properties?.width, Math.max(h * 2, Math.max(1, ...lines.map((l) => l.length)) * h * 0.65));
          add(c[0], c[1] - Math.max(h, lines.length * h * 1.35)); add(c[0] + estW, c[1] + h);
        }
        break;
      case "table":
        if (c.length >= 2) { const t = getTableLayout(e, 4); add(c[0], c[1] - t.rows * t.rowH); add(c[0] + t.cols * t.colW, c[1]); }
        break;
      case "dimension": {
        addPairs(c);
        const center = extractPoint(e.properties?.center);
        if (center) add(center[0], center[1]);
        const off = finNum(e.properties?.offset, 0);
        if (c.length >= 4 && off !== 0) {
          const dx = c[2] - c[0], dy = c[3] - c[1], len = Math.hypot(dx, dy) || 1;
          add(c[0] - (dy / len) * off, c[1] + (dx / len) * off);
          add(c[2] - (dy / len) * off, c[3] + (dx / len) * off);
        }
        if (c.length >= 2) add(c[0] + 10, c[1] + 5);
        break;
      }
      case "symbol":
        if (c.length >= 4 && e.properties?.subtype === "add_center_line") { add(c[0], c[1]); add(c[2], c[3]); }
        else if (c.length >= 2) {
          const sz = posNum(e.properties?.size, posNum(e.properties?.radius, c.length >= 3 ? posNum(c[2], 10) : 10));
          add(c[0] - sz, c[1] - sz); add(c[0] + sz * 2.5, c[1] + sz);
        }
        break;
      case "viewport":
        if (c.length >= 2) { add(c[0], c[1]); add(c[0] + (c.length >= 4 ? c[2] : 100), c[1] + (c.length >= 4 ? c[3] : 100)); }
        break;
      default:
        addPairs(c);
    }
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

function arcPath(cx: number, cy: number, r: number, a0: number, a1: number, yFlip: (y: number) => number): string | null {
  const angles = resolveArcAngles(a0, a1);
  if (!angles) return null;
  const x0 = cx + r * Math.cos(angles.startAngle), y0 = yFlip(cy + r * Math.sin(angles.startAngle));
  if (angles.sweep >= TWO_PI - 1e-6) {
    const xm = cx + r * Math.cos(angles.startAngle + Math.PI), ym = yFlip(cy + r * Math.sin(angles.startAngle + Math.PI));
    return `M ${x0} ${y0} A ${r} ${r} 0 1 0 ${xm} ${ym} A ${r} ${r} 0 1 0 ${x0} ${y0}`;
  }
  return `M ${x0} ${y0} A ${r} ${r} 0 ${angles.sweep > Math.PI ? 1 : 0} 0 ${cx + r * Math.cos(angles.endAngle)} ${yFlip(cy + r * Math.sin(angles.endAngle))}`;
}

function arrowHeadSvg(tipX: number, tipY: number, fromX: number, fromY: number, size: number, color: string): string {
  const dx = tipX - fromX, dy = tipY - fromY, len = Math.hypot(dx, dy);
  if (len < 1e-9) return "";
  const ux = dx / len, uy = dy / len, bx = tipX - ux * size, by = tipY - uy * size, px = -uy * size * 0.35, py = ux * size * 0.35;
  return `<polygon points="${tipX},${tipY} ${bx + px},${by + py} ${bx - px},${by - py}" fill="${escapeXml(color)}"/>`;
}

function renderDimensionSvg(e: Entity2D, yFlip: (y: number) => number, stroke: string, sw: number, fs: number): string {
  const c = e.coords, p = e.properties;
  const sub = typeof p?.subtype === "string" ? p.subtype : "dimension";
  const elems: string[] = [];
  const arrowSize = Math.max(fs * 0.65, sw * 5), col = stroke === "#222" ? "#1f4e79" : stroke;
  const textOv = typeof p?.text === "string" && p.text.trim() ? p.text.trim() : undefined;

  const drawSpan = (x1: number, y1: number, x2: number, y2: number, off: number, label?: string) => {
    const dx = x2 - x1, dy = y2 - y1, dist = Math.hypot(dx, dy);
    const nx = dist > 1e-9 ? -dy / dist : 0, ny = dist > 1e-9 ? dx / dist : 1;
    const d1x = x1 + nx * off, d2x = x2 + nx * off, sd1y = yFlip(y1 + ny * off), sd2y = yFlip(y2 + ny * off);
    elems.push(
      svgLine(x1, yFlip(y1), d1x, sd1y, col, sw * 0.8, ' fill="none"'),
      svgLine(x2, yFlip(y2), d2x, sd2y, col, sw * 0.8, ' fill="none"'),
      svgLine(d1x, sd1y, d2x, sd2y, col, sw, ' fill="none"'),
      arrowHeadSvg(d1x, sd1y, d2x, sd2y, arrowSize, col),
      arrowHeadSvg(d2x, sd2y, d1x, sd1y, arrowSize, col),
      svgText((d1x + d2x) / 2, (sd1y + sd2y) / 2 - fs * 0.35, fs, col, escapeXml(label ?? `${Number(dist.toFixed(2))}`), ' text-anchor="middle"'),
    );
  };

  if ((sub === "add_linear_dimension" || sub === "add_aligned_dimension") && c.length >= 4) {
    drawSpan(c[0], c[1], c[2], c[3], finNum(p?.offset, 10), textOv);
  } else if (sub === "add_angular_dimension" && c.length >= 6) {
    const [vx, vy, p1x, p1y, p2x, p2y] = c;
    const a1 = Math.atan2(p1y - vy, p1x - vx), a2 = Math.atan2(p2y - vy, p2x - vx);
    let delta = a2 - a1;
    while (delta < 0) delta += Math.PI * 2;
    if (delta > Math.PI) delta = Math.PI * 2 - delta;
    const r = Math.max(fs * 2, Math.min(Math.hypot(p1x - vx, p1y - vy), Math.hypot(p2x - vx, p2y - vy)) * 0.6);
    const svy = yFlip(vy), midA = a1 + (a2 - a1) / 2;
    const angularPath = arcPath(vx, vy, r, a1, a2, yFlip);
    elems.push(
      svgLine(vx, svy, p1x, yFlip(p1y), col, sw * 0.8), svgLine(vx, svy, p2x, yFlip(p2y), col, sw * 0.8),
      ...(angularPath ? [`<path d="${escapeXml(angularPath)}" fill="none" stroke="${escapeXml(col)}" stroke-width="${sw}"/>`] : []),
      svgText(vx + (r + fs) * Math.cos(midA), yFlip(vy + (r + fs) * Math.sin(midA)), fs, col, escapeXml(textOv ?? `${((delta * 180) / Math.PI).toFixed(1)}°`), ' text-anchor="middle"'),
    );
  } else if ((sub === "add_radius_dimension" || sub === "add_diameter_dimension") && c.length >= 2) {
    const isDia = sub === "add_diameter_dimension", [lx, ly] = c, center = extractPoint(p?.center);
    const cx = center ? center[0] : lx - fs * 3, cy = center ? center[1] : ly;
    const radius = finNum(p?.radius, Math.hypot(lx - cx, ly - cy)), scy = yFlip(cy), sly = yFlip(ly);
    elems.push(
      svgLine(cx, scy, lx, sly, col, sw), arrowHeadSvg(lx, sly, cx, scy, arrowSize, col),
      svgText(lx + fs * 0.4, sly - fs * 0.25, fs, col, escapeXml(textOv ?? `${isDia ? "Ø" : "R"}${Number((isDia ? radius * 2 : radius).toFixed(2))}`)),
    );
  } else if (sub === "add_ordinate_dimension" && c.length >= 4) {
    const [px, py, dx, dy] = c, axis = p?.axis === "y" ? "y" : "x", val = axis === "x" ? px - dx : py - dy;
    const spy = yFlip(py), tx = axis === "x" ? px : px + fs * 2.5, ty = axis === "x" ? spy - fs * 2.5 : spy;
    elems.push(svgLine(px, spy, tx, ty, col, sw), svgText(tx + fs * 0.25, ty - fs * 0.25, fs, col, escapeXml(textOv ?? `${axis.toUpperCase()}=${Number(val.toFixed(2))}`)));
  } else if (sub === "add_baseline_dimension" && c.length >= 2) {
    const baseOff = finNum(p?.baseline, 10);
    if (c.length === 2) drawSpan(0, c[1], c[0], c[1], baseOff, textOv);
    else for (let i = 2; i + 1 < c.length; i += 2) drawSpan(c[0], c[1], c[i], c[i + 1], baseOff * (i / 2));
  } else if (sub === "add_continued_dimension" && c.length >= 4) {
    const off = finNum(p?.offset, 10);
    for (let i = 0; i + 3 < c.length; i += 2) drawSpan(c[i], c[i + 1], c[i + 2], c[i + 3], off);
  } else if (c.length >= 2) {
    elems.push(svgText(c[0], yFlip(c[1]), fs, col, escapeXml((textOv ?? (typeof p?.value === "number" ? String(p.value) : "DIM")) || "DIM")));
  }
  return `<g class="cad-dimension" data-subtype="${escapeXml(sub)}">${elems.join("")}</g>`;
}

function renderSymbolSvg(e: Entity2D, yFlip: (y: number) => number, stroke: string, sw: number, fs: number): string {
  const c = e.coords, p = e.properties;
  if (c.length < 2) return `<g class="cad-symbol"></g>`;
  const x = c[0], y = yFlip(c[1]), sub = typeof p?.subtype === "string" ? p.subtype : "";

  if (p?.kind === "north_arrow") {
    const sz = posNum(p.size, c.length >= 3 ? posNum(c[2], 10) : 10);
    const tipY = y - sz, baseY = y + sz * 0.5, wX = sz * 0.35, midY = y + sz * 0.15;
    return `<g class="cad-north-arrow"><polygon points="${x},${tipY} ${x - wX},${baseY} ${x},${midY}" fill="#111111" stroke="#111111" stroke-width="${sw}"/><polygon points="${x},${tipY} ${x + wX},${baseY} ${x},${midY}" fill="#ffffff" stroke="#111111" stroke-width="${sw}"/></g>`;
  }
  if (sub === "add_surface_finish_symbol") {
    const sz = Math.max(fs * 1.4, 5);
    return `<g class="cad-surface-finish"><path d="M ${x - sz * 0.6} ${y - sz * 0.8} L ${x} ${y} L ${x + sz * 0.8} ${y - sz * 1.6} L ${x + sz * 2.2} ${y - sz * 1.6}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw * 1.2}"/>${svgText(x + sz * 0.9, y - sz * 1.85, fs, stroke, escapeXml(typeof p?.roughness === "string" ? p.roughness : "Ra"))}</g>`;
  }
  if (sub === "add_weld_symbol") {
    const sz = Math.max(fs * 1.3, 5);
    const weld = typeof p?.symbol === "string" ? p.symbol
      : typeof p?.options === "object" && p.options !== null && "type" in p.options ? String((p.options as Record<string, unknown>).type) : "weld";
    return `<g class="cad-weld-symbol">${svgLine(x - sz * 1.2, y + sz * 0.9, x, y, stroke, sw)}${arrowHeadSvg(x - sz * 1.2, y + sz * 0.9, x, y, Math.max(fs * 0.5, sw * 4), stroke)}${svgLine(x, y, x + sz * 3, y, stroke, sw)}<polygon points="${x + sz * 0.8},${y} ${x + sz * 0.8},${y - sz * 0.7} ${x + sz * 1.5},${y}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"/>${svgText(x + sz * 1.7, y - sz * 0.25, fs, stroke, escapeXml(weld))}</g>`;
  }
  if (sub === "add_gdt_frame") {
    const parts = [typeof p?.symbol === "string" ? p.symbol : "⌖", typeof p?.tolerance === "string" ? p.tolerance : "", typeof p?.datum === "string" ? p.datum : ""].filter(Boolean);
    const cellH = Math.max(fs * 1.8, 7);
    let cx = x;
    return `<g class="cad-gdt-frame">${parts.map((part) => {
      const cw = Math.max(cellH * 1.1, part.length * fs * 0.65 + fs);
      const out = `${svgRect(cx, y - cellH, cw, cellH, "#ffffff", stroke, sw)}${svgText(cx + cw / 2, y - cellH * 0.3, fs, stroke, escapeXml(part), ' text-anchor="middle"')}`;
      cx += cw;
      return out;
    }).join("")}</g>`;
  }
  if (sub === "add_center_mark") {
    const r = posNum(p?.radius, 0) ? (p!.radius as number) * 1.15 : Math.max(fs * 1.6, 6);
    const dash = ` stroke-dasharray="${(r * 0.35).toFixed(2)} ${(r * 0.12).toFixed(2)} ${(r * 0.1).toFixed(2)} ${(r * 0.12).toFixed(2)}"`;
    const col = stroke === "#222" ? "#c0392b" : stroke;
    return `<g class="cad-center-mark">${svgLine(x - r, y, x + r, y, col, sw * 0.85, dash)}${svgLine(x, y - r, x, y + r, col, sw * 0.85, dash)}</g>`;
  }
  if (sub === "add_center_line") {
    const col = stroke === "#222" ? "#c0392b" : stroke, half = Math.max(fs * 3, 12);
    const hasEnd = c.length >= 4 && (Math.abs(c[2] - c[0]) > 1e-6 || Math.abs(c[3] - c[1]) > 1e-6);
    const [x1, y1, x2, y2] = hasEnd ? [x, y, c[2], yFlip(c[3])] : [x - half, y, x + half, y];
    return `<g class="cad-center-line">${svgLine(x1, y1, x2, y2, col, sw * 0.85, ' stroke-dasharray="6 2 1.5 2"')}</g>`;
  }
  const label = String(p?.label ?? p?.symbol ?? p?.roughness ?? p?.kind ?? "");
  return `<g class="cad-symbol"><circle cx="${x}" cy="${y}" r="${Math.max(2, fs * 0.4)}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"/>${label ? svgText(x + fs * 0.6, y + fs * 0.3, fs, stroke, escapeXml(label)) : ""}</g>`;
}

/** Render 2D entities to SVG (mm, Y-up flipped into viewBox [ox, 0, w, h]). */
export function entitiesToSvg(entities: readonly Entity2D[], options?: SvgRenderOptions): string {
  if (!entities.length) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="1" y="1" width="98" height="98" fill="none" stroke="#999" stroke-dasharray="4 2"/><text x="50" y="50" text-anchor="middle" font-size="8" fill="#666">empty</text></svg>`;
  }
  validateTableRenderBudgets(entities, options);
  const bbox = options?.viewportBounds ?? computeBBox(entities);
  if (!bbox) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="10" y="50" font-size="8">no bounds</text></svg>`;

  const rawW = Math.max(bbox.maxX - bbox.minX, 1e-6), rawH = Math.max(bbox.maxY - bbox.minY, 1e-6);
  const span = Math.max(rawW, rawH), pad = options?.viewportBounds ? 0 : Math.max(2, span * 0.03);
  const w = rawW + pad * 2, h = rawH + pad * 2, ox = bbox.minX - pad, oy = bbox.minY - pad;
  const yFlip = (y: number) => h - (y - oy);
  const baseStroke = Math.max(0.25, Math.min(span * 0.0025, 20));
  const baseFs = Math.max(3.5, Math.min(span * 0.028, 120));
  const parts: string[] = [];

  for (const e of entities) {
    const c = e.coords, p = e.properties;
    const stroke = resolveStrokeColor(e, options), sw = Math.max(baseStroke, posNum(p?.lineweight, 0));
    const dash = resolveDashArray(e), dashAttr = dash ? ` stroke-dasharray="${dash}"` : "";
    const fill = resolveFill(e, options?.visualStyle, stroke);

    switch (e.type) {
      case "point":
        if (c.length >= 2) parts.push(`<circle cx="${c[0]}" cy="${yFlip(c[1])}" r="${Math.max(1.2, baseStroke * 3)}" fill="${escapeXml(stroke)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"/>`);
        break;
      case "line":
        if (c.length < 4) break;
        if (p?.kind === "scale_bar_segment") {
          const barH = Math.max(baseFs * 0.45, sw * 4);
          parts.push(svgRect(Math.min(c[0], c[2]), yFlip(c[1]) - barH / 2, Math.abs(c[2] - c[0]), barH, (typeof p.segmentIndex === "number" ? p.segmentIndex : 0) % 2 === 0 ? "#111111" : "#ffffff", "#111111", sw));
        } else {
          parts.push(svgLine(c[0], yFlip(c[1]), c[2], yFlip(c[3]), p?.kind === "coordinate_grid" ? "#aaaaaa" : stroke, sw, `${dashAttr} fill="none"`));
        }
        break;
      case "circle":
        if (c.length >= 3) parts.push(`<circle cx="${c[0]}" cy="${yFlip(c[1])}" r="${c[2]}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr}/>`);
        break;
      case "arc":
        if (c.length >= 5) {
          const path = arcPath(c[0], c[1], c[2], c[3], c[4], yFlip);
          if (path) parts.push(`<path d="${escapeXml(path)}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr}/>`);
        }
        break;
      case "rectangle":
        if (c.length >= 4) parts.push(svgRect(c[0], yFlip(c[1] + c[3]), c[2], c[3], fill, stroke, sw, ` rx="${typeof p?.cornerRadius === "number" ? p.cornerRadius : 0}"${dashAttr}`));
        break;
      case "ellipse":
        if (c.length >= 5) parts.push(`<ellipse cx="${c[0]}" cy="${yFlip(c[1])}" rx="${c[2]}" ry="${c[3]}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr} transform="rotate(${(-c[4] * 180) / Math.PI} ${c[0]} ${yFlip(c[1])})"/>`);
        break;
      case "polygon":
      case "polyline":
      case "spline":
        if (c.length >= 2) {
          const pts = escapeXml(coordsToPointString(c, yFlip));
          const closed = e.type === "polygon" ? p?.closed !== false : e.type === "polyline" && Boolean(e.closed);
          parts.push(closed ? `<polygon points="${pts}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr}/>` : `<polyline points="${pts}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr}/>`);
        }
        break;
      case "leader":
      case "multileader": {
        if (c.length < 2) break;
        const elems = [`<polyline points="${escapeXml(coordsToPointString(c, yFlip))}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${sw}"${dashAttr}/>`];
        if (c.length >= 4) elems.push(arrowHeadSvg(c[0], yFlip(c[1]), c[2], yFlip(c[3]), Math.max(baseFs * 0.6, sw * 4.5), stroke));
        const label = (typeof p?.annotation === "string" && p.annotation) || (typeof p?.content === "string" && p.content) || "";
        if (label) elems.push(svgText(c[c.length - 2] + baseFs * 0.35, yFlip(c[c.length - 1]), baseFs, stroke, escapeXml(label)));
        parts.push(`<g class="cad-${e.type}">${elems.join("")}</g>`);
        break;
      }
      case "text":
        if (c.length >= 2) {
          const px = c[0], py = yFlip(c[1]), rot = finNum(p?.rotation, 0);
          const extra = `${p?.kind === "north_arrow_label" ? ' text-anchor="middle" font-weight="bold"' : ""}${rot !== 0 ? ` transform="rotate(${-rot} ${px} ${py})"` : ""}`;
          parts.push(svgText(px, py, posNum(p?.height, baseFs), stroke, escapeXml(typeof p?.content === "string" ? p.content : ""), extra));
        }
        break;
      case "mtext": {
        if (c.length < 2) break;
        const px = c[0], py = yFlip(c[1]), fs = posNum(p?.height, baseFs), lh = fs * 1.35;
        if (p?.source === "pdf-underlay") {
          const uw = posNum(p.width, 100), uh = posNum(p.height, 70);
          const cap = [String(p.filename ?? "underlay.pdf"), typeof p.pageCount === "number" ? `${p.pageCount}p` : "", typeof p.byteLength === "number" ? `${p.byteLength}B` : ""].filter(Boolean).join(" | ");
          parts.push(`<g class="cad-pdf-underlay">${svgRect(px, py - uh, uw, uh, "rgba(240,245,250,0.6)", "#557799", sw, ' stroke-dasharray="4 2"')}${svgText(px + uw / 2, py - uh / 2, fs, "#334455", escapeXml(cap), ' text-anchor="middle"')}</g>`);
          break;
        }
        const lines = (typeof p?.content === "string" ? p.content : "").split(/\r?\n/);
        if (p?.kind === "legend") {
          const boxW = Math.max(fs * 6, Math.max(6, ...lines.map((l) => l.length)) * fs * 0.72 + fs * 2);
          const boxH = Math.max(lh * 1.5, lines.length * lh + fs);
          const pal = ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b"];
          const lp = [svgRect(px, py, boxW, boxH, "#ffffff", "#333333", sw)];
          lines.forEach((line, i) => {
            const ly = py + fs * 1.15 + i * lh;
            if (i === 0) lp.push(svgText(px + fs * 0.5, ly, fs, "#111111", escapeXml(line), ' font-weight="bold"'));
            else {
              const s = fs * 0.65;
              lp.push(svgRect(px + fs * 0.5, ly - s * 0.85, s, s, pal[(i - 1) % pal.length], "#333", sw * 0.6), svgText(px + fs * 1.4, ly, fs, "#222222", escapeXml(line)));
            }
          });
          parts.push(`<g class="cad-legend">${lp.join("")}</g>`);
          break;
        }
        parts.push(svgText(px, py, fs, stroke, lines.map((l, i) => `<tspan x="${px}" dy="${i === 0 ? 0 : lh}">${escapeXml(l)}</tspan>`).join("")));
        break;
      }
      case "table": {
        if (c.length < 2) break;
        const px = c[0], pyTop = yFlip(c[1]), fs = Math.max(3, baseFs * 0.85);
        const { rows, cols, colW, rowH, cells, safety } = getTableLayout(e, fs);
        const totalW = cols * colW, totalH = rows * rowH;
        assertTableSvgOutputBudget(safety, [stroke]);
        const tbl = [svgRect(px, pyTop, totalW, totalH, "#ffffff", stroke, sw)];
        for (let r = 1; r < rows; r++) tbl.push(svgLine(px, pyTop + r * rowH, px + totalW, pyTop + r * rowH, stroke, sw * 0.8));
        for (let col = 1; col < cols; col++) tbl.push(svgLine(px + col * colW, pyTop, px + col * colW, pyTop + totalH, stroke, sw * 0.8));
        for (let r = 0; r < rows; r++) for (let col = 0; col < cols; col++) {
          const val = tableCellText(cells[r]?.[col]);
          if (val.length > 0) tbl.push(svgText(px + col * colW + fs * 0.35, pyTop + r * rowH + rowH * 0.68, fs, stroke, escapeXml(val)));
        }
        parts.push(`<g class="cad-table">${tbl.join("")}</g>`);
        break;
      }
      case "dimension": parts.push(renderDimensionSvg(e, yFlip, stroke, sw, baseFs)); break;
      case "symbol": parts.push(renderSymbolSvg(e, yFlip, stroke, sw, baseFs)); break;
      case "viewport":
        if (c.length >= 2) {
          const vw = c.length >= 4 ? c[2] : 100, vh = c.length >= 4 ? c[3] : 100, topY = yFlip(c[1] + vh);
          const lbl = `${String(p?.name ?? "Viewport")}${typeof p?.viewType === "string" ? ` (${p.viewType})` : ""}`;
          parts.push(`<g class="cad-viewport">${svgRect(c[0], topY, vw, vh, "none", "#666699", sw, ' stroke-dasharray="4 2"')}${svgText(c[0] + baseFs * 0.4, topY + baseFs * 1.1, baseFs * 0.9, "#444466", escapeXml(lbl))}</g>`);
        }
        break;
    }
  }

  const inner = parts.join("\n  ");
  return options?.viewportBounds
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${ox} 0 ${w} ${h}">\n  <defs><clipPath id="cad-vp-clip"><rect x="${ox}" y="0" width="${w}" height="${h}"/></clipPath></defs>\n  <g clip-path="url(#cad-vp-clip)">\n  ${inner}\n  </g>\n</svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${ox} 0 ${w} ${h}">\n  ${inner}\n</svg>`;
}
