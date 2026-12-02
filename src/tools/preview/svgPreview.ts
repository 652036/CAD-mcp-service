import type { Entity2D } from "../../core/types.js";
import {
  assertTableSvgOutputBudget,
  estimateTableSvgOutputBytes,
  TABLE_RENDER_LIMITS,
  tableCellText,
  validateTableLayout,
  type ValidatedTableLayout,
} from "../../utils/tableLimits.js";

const FONT_FAMILY = "Microsoft YaHei, SimHei, PingFang SC, Noto Sans CJK SC, Arial, sans-serif";
const TWO_PI = Math.PI * 2;

interface ResolvedArcAngles {
  startAngle: number;
  endAngle: number;
  sweep: number;
}

function resolveArcAngles(startAngle: number, endAngle: number): ResolvedArcAngles | null {
  if (!Number.isFinite(startAngle) || !Number.isFinite(endAngle)) {
    return null;
  }

  const startRemainder = startAngle % TWO_PI;
  const endRemainder = endAngle % TWO_PI;
  const normalizedStart = startRemainder < 0 ? startRemainder + TWO_PI : startRemainder;
  const normalizedEnd = endRemainder < 0 ? endRemainder + TWO_PI : endRemainder;
  const rawSweep = endAngle - startAngle;
  let sweep: number;

  if (Number.isFinite(rawSweep)) {
    sweep = rawSweep >= TWO_PI ? TWO_PI : rawSweep % TWO_PI;
    if (sweep <= 0) {
      sweep += TWO_PI;
    }
  } else {
    sweep = (normalizedEnd - normalizedStart + TWO_PI) % TWO_PI;
    if (sweep <= 0) {
      sweep = TWO_PI;
    }
  }

  const resolvedEnd = normalizedStart + sweep;
  if (
    !Number.isFinite(normalizedStart) ||
    !Number.isFinite(normalizedEnd) ||
    !Number.isFinite(sweep) ||
    !Number.isFinite(resolvedEnd) ||
    sweep <= 0 ||
    sweep > TWO_PI
  ) {
    return null;
  }

  return { startAngle: normalizedStart, endAngle: resolvedEnd, sweep };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Flat coords [x0,y0,x1,y1,...] → SVG points string */
function coordsToPointString(
  coords: readonly number[],
  yFlip: (y: number) => number,
): string {
  const parts: string[] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) {
    parts.push(`${coords[i]},${yFlip(coords[i + 1])}`);
  }
  return parts.join(" ");
}

/** Map mathematical Y-up to SVG Y-down inside viewBox [ox, 0, w, h]. */
function makeYFlip(minY: number, height: number): (y: number) => number {
  return (y: number) => height - (y - minY);
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SvgRenderOptions {
  visualStyle?: string;
  viewportBounds?: BBox;
  layerColors?: ReadonlyMap<string, string> | Record<string, string>;
}

function getLayerColor(
  layer: string | undefined,
  layerColors?: ReadonlyMap<string, string> | Record<string, string>,
): string | undefined {
  if (!layerColors) return undefined;
  const key = layer ?? "0";
  if (layerColors instanceof Map) {
    return layerColors.get(key);
  }
  return (layerColors as Record<string, string>)[key];
}

function resolveStrokeColor(e: Entity2D, options?: SvgRenderOptions): string {
  const propColor = e.properties?.color;
  if (typeof propColor === "string" && propColor.trim().length > 0) {
    return propColor.trim();
  }
  const lc = getLayerColor(e.layer, options?.layerColors);
  if (typeof lc === "string" && lc.trim().length > 0) {
    return lc.trim();
  }
  return "#222";
}

function resolveDashArray(e: Entity2D): string | undefined {
  const lt = typeof e.properties?.linetype === "string" ? e.properties.linetype.toLowerCase() : "";
  if (lt === "dashed" || lt === "hidden") return "4 2";
  if (lt === "center" || lt === "dashdot") return "6 2 1.5 2";
  if (lt === "dotted" || lt === "dot") return "1 2";
  if (e.properties?.kind === "coordinate_grid") return "3 3";
  return undefined;
}

function resolveFill(
  e: Entity2D,
  visualStyle: string | undefined,
  strokeColor: string,
): string {
  if (typeof e.properties?.fill === "string" && e.properties.fill.trim().length > 0) {
    return e.properties.fill.trim();
  }
  const style = (visualStyle ?? "").toLowerCase();
  if (style === "shaded" || style === "realistic" || style === "conceptual") {
    return strokeColor === "#222" ? "rgba(70,130,180,0.16)" : "rgba(70,130,180,0.12)";
  }
  if (style === "hidden") {
    return "#ffffff";
  }
  return "none";
}

function validateTableRenderBudgets(
  entities: readonly Entity2D[],
  options?: SvgRenderOptions,
): void {
  let logicalCells = 0;
  let renderedPrimitives = 0;
  let estimatedSvgBytes = 0;

  for (const entity of entities) {
    if (entity.type !== "table") continue;
    const layout = validateTableLayout(entity.properties);
    const strokeColor = resolveStrokeColor(entity, options);
    assertTableSvgOutputBudget(layout, [strokeColor]);
    logicalCells += layout.rows * layout.cols;
    renderedPrimitives += layout.renderedPrimitives;
    estimatedSvgBytes += estimateTableSvgOutputBytes(layout, [strokeColor]);

    if (logicalCells > TABLE_RENDER_LIMITS.maxLogicalCells) {
      throw new Error(
        `Invalid table preview: logical cell count must not exceed ${TABLE_RENDER_LIMITS.maxLogicalCells}`,
      );
    }
    if (renderedPrimitives > TABLE_RENDER_LIMITS.maxRenderedPrimitives) {
      throw new Error(
        `Invalid table preview: rendered primitive count must not exceed ${TABLE_RENDER_LIMITS.maxRenderedPrimitives}`,
      );
    }
    if (estimatedSvgBytes > TABLE_RENDER_LIMITS.maxSvgBytes) {
      throw new Error(
        `Invalid table preview: estimated SVG output must not exceed ${TABLE_RENDER_LIMITS.maxSvgBytes} bytes`,
      );
    }
  }
}

function getTableLayout(e: Entity2D, defaultFontSize: number): {
  rows: number;
  cols: number;
  colW: number;
  rowH: number;
  cells: readonly (readonly unknown[])[];
  safety: ValidatedTableLayout;
} {
  const safety = validateTableLayout(e.properties);
  const { rows, cols, cells, maxChars } = safety;
  const colW =
    typeof e.properties?.colWidth === "number" && e.properties.colWidth > 0
      ? e.properties.colWidth
      : Math.max(18, Math.min(60, defaultFontSize * (maxChars * 0.7 + 2)));
  const rowH =
    typeof e.properties?.rowHeight === "number" && e.properties.rowHeight > 0
      ? e.properties.rowHeight
      : Math.max(7, defaultFontSize * 2.1);
  return { rows, cols, colW, rowH, cells, safety };
}

function extractPoint(obj: unknown): [number, number] | null {
  if (
    obj &&
    typeof obj === "object" &&
    typeof (obj as { x?: unknown }).x === "number" &&
    typeof (obj as { y?: unknown }).y === "number" &&
    Number.isFinite((obj as { x: number }).x) &&
    Number.isFinite((obj as { y: number }).y)
  ) {
    return [(obj as { x: number }).x, (obj as { y: number }).y];
  }
  return null;
}

export function computeBBox(entities: readonly Entity2D[]): BBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };

  const addCoordsPairs = (coords: readonly number[]) => {
    for (let i = 0; i + 1 < coords.length; i += 2) {
      add(coords[i], coords[i + 1]);
    }
  };

  for (const e of entities) {
    const c = e.coords;
    switch (e.type) {
      case "point":
        if (c.length >= 2) {
          add(c[0], c[1]);
        }
        break;
      case "line":
        if (c.length >= 4) {
          add(c[0], c[1]);
          add(c[2], c[3]);
        }
        break;
      case "circle":
        if (c.length >= 3) {
          const cx = c[0];
          const cy = c[1];
          const r = Math.abs(c[2]);
          add(cx - r, cy - r);
          add(cx + r, cy + r);
        }
        break;
      case "arc":
        if (c.length >= 5) {
          const cx = c[0];
          const cy = c[1];
          const radius = Math.abs(c[2]);
          const angles = resolveArcAngles(c[3], c[4]);
          if (!angles) {
            break;
          }
          const steps = 32;
          for (let i = 0; i <= steps; i++) {
            const t = angles.startAngle + (angles.sweep * i) / steps;
            add(cx + radius * Math.cos(t), cy + radius * Math.sin(t));
          }
        }
        break;
      case "ellipse":
        if (c.length >= 4) {
          const cx = c[0];
          const cy = c[1];
          const rx = Math.abs(c[2]);
          const ry = Math.abs(c[3]);
          const rot = c.length >= 5 && Number.isFinite(c[4]) ? c[4] : 0;
          const cos = Math.cos(rot);
          const sin = Math.sin(rot);
          const halfX = Math.hypot(rx * cos, ry * sin);
          const halfY = Math.hypot(rx * sin, ry * cos);
          add(cx - halfX, cy - halfY);
          add(cx + halfX, cy + halfY);
        }
        break;
      case "rectangle":
        if (c.length >= 4) {
          const x = c[0];
          const y = c[1];
          const width = c[2];
          const height = c[3];
          add(x, y);
          add(x + width, y + height);
        }
        break;
      case "polygon":
      case "polyline":
      case "spline":
      case "leader":
      case "multileader":
        addCoordsPairs(c);
        break;
      case "text":
      case "mtext": {
        if (c.length >= 2) {
          const content = String(e.properties?.content ?? "");
          const lines = content.length > 0 ? content.split(/\r?\n/) : [""];
          const h =
            typeof e.properties?.height === "number" && e.properties.height > 0
              ? e.properties.height
              : 4;
          const maxLen = Math.max(1, ...lines.map((l) => l.length));
          const estW =
            typeof e.properties?.width === "number" && e.properties.width > 0
              ? e.properties.width
              : Math.max(h * 2, maxLen * h * 0.65);
          const estH = Math.max(h, lines.length * h * 1.35);
          add(c[0], c[1] - estH);
          add(c[0] + estW, c[1] + h);
        }
        break;
      }
      case "table": {
        if (c.length >= 2) {
          const { rows, cols, colW, rowH } = getTableLayout(e, 4);
          add(c[0], c[1] - rows * rowH);
          add(c[0] + cols * colW, c[1]);
        }
        break;
      }
      case "dimension": {
        addCoordsPairs(c);
        const center = extractPoint(e.properties?.center);
        if (center) add(center[0], center[1]);
        const offset = typeof e.properties?.offset === "number" && Number.isFinite(e.properties.offset)
          ? e.properties.offset
          : 0;
        if (c.length >= 4 && offset !== 0) {
          const dx = c[2] - c[0];
          const dy = c[3] - c[1];
          const len = Math.hypot(dx, dy) || 1;
          const nx = -dy / len;
          const ny = dx / len;
          add(c[0] + nx * offset, c[1] + ny * offset);
          add(c[2] + nx * offset, c[3] + ny * offset);
        }
        if (c.length >= 2) {
          add(c[0] + 10, c[1] + 5);
        }
        break;
      }
      case "symbol": {
        if (c.length >= 4 && e.properties?.subtype === "add_center_line") {
          add(c[0], c[1]);
          add(c[2], c[3]);
        } else if (c.length >= 2) {
          const size =
            typeof e.properties?.size === "number" && e.properties.size > 0
              ? e.properties.size
              : typeof e.properties?.radius === "number" && e.properties.radius > 0
                ? e.properties.radius
                : c.length >= 3 && Number.isFinite(c[2]) && c[2] > 0
                  ? c[2]
                  : 10;
          add(c[0] - size, c[1] - size);
          add(c[0] + size * 2.5, c[1] + size);
        }
        break;
      }
      case "viewport": {
        if (c.length >= 4) {
          add(c[0], c[1]);
          add(c[0] + c[2], c[1] + c[3]);
        } else if (c.length >= 2) {
          add(c[0], c[1]);
          add(c[0] + 100, c[1] + 100);
        }
        break;
      }
      default:
        addCoordsPairs(c);
        break;
    }
  }

  if (!Number.isFinite(minX)) {
    return null;
  }
  return { minX, minY, maxX, maxY };
}

function arcPath(
  cx: number,
  cy: number,
  r: number,
  a0: number,
  a1: number,
  yFlip: (y: number) => number,
): string | null {
  const angles = resolveArcAngles(a0, a1);
  if (!angles) {
    return null;
  }
  // Handle near-full-circle arcs cleanly with two semicircles
  if (angles.sweep >= TWO_PI - 1e-6) {
    const x0 = cx + r * Math.cos(angles.startAngle);
    const y0 = yFlip(cy + r * Math.sin(angles.startAngle));
    const xm = cx + r * Math.cos(angles.startAngle + Math.PI);
    const ym = yFlip(cy + r * Math.sin(angles.startAngle + Math.PI));
    return `M ${x0} ${y0} A ${r} ${r} 0 1 0 ${xm} ${ym} A ${r} ${r} 0 1 0 ${x0} ${y0}`;
  }
  const large = angles.sweep > Math.PI ? 1 : 0;
  const x0 = cx + r * Math.cos(angles.startAngle);
  const y0 = yFlip(cy + r * Math.sin(angles.startAngle));
  const x1 = cx + r * Math.cos(angles.endAngle);
  const y1 = yFlip(cy + r * Math.sin(angles.endAngle));
  // Internal arc convention is mathematical Y-up CCW. After yFlip to SVG Y-down,
  // CCW remains counter-clockwise in screen space -> sweep-flag = 0.
  return `M ${x0} ${y0} A ${r} ${r} 0 ${large} 0 ${x1} ${y1}`;
}

function arrowHeadSvg(
  tipX: number,
  tipY: number,
  fromX: number,
  fromY: number,
  size: number,
  color: string,
): string {
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return "";
  const ux = dx / len;
  const uy = dy / len;
  const bx = tipX - ux * size;
  const by = tipY - uy * size;
  const px = -uy * (size * 0.35);
  const py = ux * (size * 0.35);
  return `<polygon points="${tipX},${tipY} ${bx + px},${by + py} ${bx - px},${by - py}" fill="${escapeXml(color)}"/>`;
}

function renderDimensionSvg(
  e: Entity2D,
  yFlip: (y: number) => number,
  strokeColor: string,
  sw: number,
  fontSize: number,
): string {
  const c = e.coords;
  const subtype = typeof e.properties?.subtype === "string" ? e.properties.subtype : "dimension";
  const elems: string[] = [];
  const arrowSize = Math.max(fontSize * 0.65, sw * 5);
  const dimStroke = strokeColor === "#222" ? "#1f4e79" : strokeColor;
  const textOverride =
    typeof e.properties?.text === "string" && e.properties.text.trim().length > 0
      ? e.properties.text.trim()
      : undefined;

  const drawLinearSpan = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    offset: number,
    labelOverride?: string,
  ) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.hypot(dx, dy);
    const ux = dist > 1e-9 ? dx / dist : 1;
    const uy = dist > 1e-9 ? dy / dist : 0;
    const nx = -uy;
    const ny = ux;
    const d1x = x1 + nx * offset;
    const d1y = y1 + ny * offset;
    const d2x = x2 + nx * offset;
    const d2y = y2 + ny * offset;

    const sy1 = yFlip(y1);
    const sy2 = yFlip(y2);
    const sd1y = yFlip(d1y);
    const sd2y = yFlip(d2y);

    // Extension lines
    elems.push(
      `<line x1="${x1}" y1="${sy1}" x2="${d1x}" y2="${sd1y}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw * 0.8}" fill="none"/>`,
    );
    elems.push(
      `<line x1="${x2}" y1="${sy2}" x2="${d2x}" y2="${sd2y}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw * 0.8}" fill="none"/>`,
    );
    // Dimension line
    elems.push(
      `<line x1="${d1x}" y1="${sd1y}" x2="${d2x}" y2="${sd2y}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw}" fill="none"/>`,
    );
    // Arrowheads
    elems.push(arrowHeadSvg(d1x, sd1y, d2x, sd2y, arrowSize, dimStroke));
    elems.push(arrowHeadSvg(d2x, sd2y, d1x, sd1y, arrowSize, dimStroke));
    // Value label
    const mx = (d1x + d2x) / 2;
    const my = (sd1y + sd2y) / 2 - fontSize * 0.35;
    const label = labelOverride ?? `${Number(dist.toFixed(2))}`;
    elems.push(
      `<text x="${mx}" y="${my}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(dimStroke)}">${escapeXml(label)}</text>`,
    );
  };

  if (
    (subtype === "add_linear_dimension" || subtype === "add_aligned_dimension") &&
    c.length >= 4
  ) {
    const offset =
      typeof e.properties?.offset === "number" && Number.isFinite(e.properties.offset)
        ? e.properties.offset
        : 10;
    drawLinearSpan(c[0], c[1], c[2], c[3], offset, textOverride);
  } else if (subtype === "add_angular_dimension" && c.length >= 6) {
    const [vx, vy, p1x, p1y, p2x, p2y] = c;
    const a1 = Math.atan2(p1y - vy, p1x - vx);
    const a2 = Math.atan2(p2y - vy, p2x - vx);
    let delta = a2 - a1;
    while (delta < 0) delta += Math.PI * 2;
    if (delta > Math.PI) {
      delta = Math.PI * 2 - delta;
    }
    const r = Math.max(
      fontSize * 2,
      Math.min(Math.hypot(p1x - vx, p1y - vy), Math.hypot(p2x - vx, p2y - vy)) * 0.6,
    );
    const svy = yFlip(vy);
    elems.push(
      `<line x1="${vx}" y1="${svy}" x2="${p1x}" y2="${yFlip(p1y)}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw * 0.8}"/>`,
    );
    elems.push(
      `<line x1="${vx}" y1="${svy}" x2="${p2x}" y2="${yFlip(p2y)}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw * 0.8}"/>`,
    );
    const angularPath = arcPath(vx, vy, r, a1, a2, yFlip);
    if (angularPath) {
      elems.push(
        `<path d="${escapeXml(angularPath)}" fill="none" stroke="${escapeXml(dimStroke)}" stroke-width="${sw}"/>`,
      );
    }
    const midA = a1 + (a2 - a1) / 2;
    const lx = vx + (r + fontSize) * Math.cos(midA);
    const ly = yFlip(vy + (r + fontSize) * Math.sin(midA));
    const degVal = ((delta * 180) / Math.PI).toFixed(1);
    elems.push(
      `<text x="${lx}" y="${ly}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(dimStroke)}">${escapeXml(textOverride ?? `${degVal}°`)}</text>`,
    );
  } else if (
    (subtype === "add_radius_dimension" || subtype === "add_diameter_dimension") &&
    c.length >= 2
  ) {
    const isDia = subtype === "add_diameter_dimension";
    const lx = c[0];
    const ly = c[1];
    const center = extractPoint(e.properties?.center);
    const cx = center ? center[0] : lx - fontSize * 3;
    const cy = center ? center[1] : ly;
    const radius =
      typeof e.properties?.radius === "number" && Number.isFinite(e.properties.radius)
        ? e.properties.radius
        : Math.hypot(lx - cx, ly - cy);
    const scy = yFlip(cy);
    const sly = yFlip(ly);
    elems.push(
      `<line x1="${cx}" y1="${scy}" x2="${lx}" y2="${sly}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw}"/>`,
    );
    elems.push(arrowHeadSvg(lx, sly, cx, scy, arrowSize, dimStroke));
    const prefix = isDia ? "Ø" : "R";
    const val = isDia ? radius * 2 : radius;
    const label = textOverride ?? `${prefix}${Number(val.toFixed(2))}`;
    elems.push(
      `<text x="${lx + fontSize * 0.4}" y="${sly - fontSize * 0.25}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(dimStroke)}">${escapeXml(label)}</text>`,
    );
  } else if (subtype === "add_ordinate_dimension" && c.length >= 4) {
    const [px, py, dx, dy] = c;
    const axis = e.properties?.axis === "y" ? "y" : "x";
    const val = axis === "x" ? px - dx : py - dy;
    const spy = yFlip(py);
    const tx = axis === "x" ? px : px + fontSize * 2.5;
    const ty = axis === "x" ? spy - fontSize * 2.5 : spy;
    elems.push(
      `<line x1="${px}" y1="${spy}" x2="${tx}" y2="${ty}" stroke="${escapeXml(dimStroke)}" stroke-width="${sw}"/>`,
    );
    elems.push(
      `<text x="${tx + fontSize * 0.25}" y="${ty - fontSize * 0.25}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(dimStroke)}">${escapeXml(textOverride ?? `${axis.toUpperCase()}=${Number(val.toFixed(2))}`)}</text>`,
    );
  } else if (subtype === "add_baseline_dimension" && c.length >= 2) {
    const baseOffset =
      typeof e.properties?.baseline === "number" && Number.isFinite(e.properties.baseline)
        ? e.properties.baseline
        : 10;
    const x0 = c[0];
    const y0 = c[1];
    if (c.length === 2) {
      drawLinearSpan(0, y0, x0, y0, baseOffset, textOverride);
    } else {
      for (let i = 2; i + 1 < c.length; i += 2) {
        const tier = i / 2;
        drawLinearSpan(x0, y0, c[i], c[i + 1], baseOffset * tier, undefined);
      }
    }
  } else if (subtype === "add_continued_dimension" && c.length >= 4) {
    const offset =
      typeof e.properties?.offset === "number" && Number.isFinite(e.properties.offset)
        ? e.properties.offset
        : 10;
    for (let i = 0; i + 3 < c.length; i += 2) {
      drawLinearSpan(c[i], c[i + 1], c[i + 2], c[i + 3], offset, undefined);
    }
  } else if (c.length >= 2) {
    const val =
      textOverride ??
      (typeof e.properties?.value === "number" ? String(e.properties.value) : "");
    elems.push(
      `<text x="${c[0]}" y="${yFlip(c[1])}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(dimStroke)}">${escapeXml(val || "DIM")}</text>`,
    );
  }

  return `<g class="cad-dimension" data-subtype="${escapeXml(subtype)}">${elems.join("")}</g>`;
}

function renderSymbolSvg(
  e: Entity2D,
  yFlip: (y: number) => number,
  strokeColor: string,
  sw: number,
  fontSize: number,
): string {
  const c = e.coords;
  const kind = typeof e.properties?.kind === "string" ? e.properties.kind : "";
  const subtype = typeof e.properties?.subtype === "string" ? e.properties.subtype : "";
  const elems: string[] = [];

  if (kind === "north_arrow" && c.length >= 2) {
    const cx = c[0];
    const cy = yFlip(c[1]);
    const sz =
      typeof e.properties?.size === "number" && e.properties.size > 0
        ? e.properties.size
        : c.length >= 3 && Number.isFinite(c[2]) && c[2] > 0
          ? c[2]
          : 10;
    const tipY = cy - sz;
    const baseY = cy + sz * 0.5;
    const wingX = sz * 0.35;
    // Left half solid black, right half white outline (classic cartographic north arrow)
    elems.push(
      `<polygon points="${cx},${tipY} ${cx - wingX},${baseY} ${cx},${cy + sz * 0.15}" fill="#111111" stroke="#111111" stroke-width="${sw}"/>`,
    );
    elems.push(
      `<polygon points="${cx},${tipY} ${cx + wingX},${baseY} ${cx},${cy + sz * 0.15}" fill="#ffffff" stroke="#111111" stroke-width="${sw}"/>`,
    );
    return `<g class="cad-north-arrow">${elems.join("")}</g>`;
  }

  if (subtype === "add_surface_finish_symbol" && c.length >= 2) {
    const x = c[0];
    const y = yFlip(c[1]);
    const sz = Math.max(fontSize * 1.4, 5);
    const roughness = typeof e.properties?.roughness === "string" ? e.properties.roughness : "Ra";
    // Standard ISO V-checkmark surface finish symbol
    elems.push(
      `<path d="M ${x - sz * 0.6} ${y - sz * 0.8} L ${x} ${y} L ${x + sz * 0.8} ${y - sz * 1.6} L ${x + sz * 2.2} ${y - sz * 1.6}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw * 1.2}"/>`,
    );
    elems.push(
      `<text x="${x + sz * 0.9}" y="${y - sz * 1.85}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}">${escapeXml(roughness)}</text>`,
    );
    return `<g class="cad-surface-finish">${elems.join("")}</g>`;
  }

  if (subtype === "add_weld_symbol" && c.length >= 2) {
    const x = c[0];
    const y = yFlip(c[1]);
    const sz = Math.max(fontSize * 1.3, 5);
    const weldType =
      typeof e.properties?.symbol === "string"
        ? e.properties.symbol
        : typeof e.properties?.options === "object" && e.properties.options !== null && "type" in e.properties.options
          ? String((e.properties.options as Record<string, unknown>).type)
          : "weld";
    // Arrow + horizontal reference line + fillet triangle + label
    elems.push(
      `<line x1="${x - sz * 1.2}" y1="${y + sz * 0.9}" x2="${x}" y2="${y}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
    );
    elems.push(arrowHeadSvg(x - sz * 1.2, y + sz * 0.9, x, y, Math.max(fontSize * 0.5, sw * 4), strokeColor));
    elems.push(
      `<line x1="${x}" y1="${y}" x2="${x + sz * 3}" y2="${y}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
    );
    elems.push(
      `<polygon points="${x + sz * 0.8},${y} ${x + sz * 0.8},${y - sz * 0.7} ${x + sz * 1.5},${y}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
    );
    elems.push(
      `<text x="${x + sz * 1.7}" y="${y - sz * 0.25}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}">${escapeXml(weldType)}</text>`,
    );
    return `<g class="cad-weld-symbol">${elems.join("")}</g>`;
  }

  if (subtype === "add_gdt_frame" && c.length >= 2) {
    const x = c[0];
    const y = yFlip(c[1]);
    const sym = typeof e.properties?.symbol === "string" ? e.properties.symbol : "⌖";
    const tol = typeof e.properties?.tolerance === "string" ? e.properties.tolerance : "";
    const datum = typeof e.properties?.datum === "string" ? e.properties.datum : "";
    const compartments = [sym, tol, ...(datum ? [datum] : [])].filter((v) => v.length > 0);
    const cellH = Math.max(fontSize * 1.8, 7);
    let cursorX = x;
    for (const part of compartments) {
      const cellW = Math.max(cellH * 1.1, (part.length * fontSize * 0.65) + fontSize);
      elems.push(
        `<rect x="${cursorX}" y="${y - cellH}" width="${cellW}" height="${cellH}" fill="#ffffff" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
      );
      elems.push(
        `<text x="${cursorX + cellW / 2}" y="${y - cellH * 0.3}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}">${escapeXml(part)}</text>`,
      );
      cursorX += cellW;
    }
    return `<g class="cad-gdt-frame">${elems.join("")}</g>`;
  }

  if (subtype === "add_center_mark" && c.length >= 2) {
    const cx = c[0];
    const cy = yFlip(c[1]);
    const r =
      typeof e.properties?.radius === "number" && e.properties.radius > 0
        ? e.properties.radius * 1.15
        : Math.max(fontSize * 1.6, 6);
    const dash = `${(r * 0.35).toFixed(2)} ${(r * 0.12).toFixed(2)} ${(r * 0.1).toFixed(2)} ${(r * 0.12).toFixed(2)}`;
    const cmStroke = strokeColor === "#222" ? "#c0392b" : strokeColor;
    elems.push(
      `<line x1="${cx - r}" y1="${cy}" x2="${cx + r}" y2="${cy}" stroke="${escapeXml(cmStroke)}" stroke-width="${sw * 0.85}" stroke-dasharray="${dash}"/>`,
    );
    elems.push(
      `<line x1="${cx}" y1="${cy - r}" x2="${cx}" y2="${cy + r}" stroke="${escapeXml(cmStroke)}" stroke-width="${sw * 0.85}" stroke-dasharray="${dash}"/>`,
    );
    return `<g class="cad-center-mark">${elems.join("")}</g>`;
  }

  if (subtype === "add_center_line" && c.length >= 2) {
    const cmStroke = strokeColor === "#222" ? "#c0392b" : strokeColor;
    let x1 = c[0];
    let y1 = yFlip(c[1]);
    let x2: number;
    let y2: number;
    if (c.length >= 4 && (Math.abs(c[2] - c[0]) > 1e-6 || Math.abs(c[3] - c[1]) > 1e-6)) {
      x2 = c[2];
      y2 = yFlip(c[3]);
    } else {
      const half = Math.max(fontSize * 3, 12);
      x1 = c[0] - half;
      x2 = c[0] + half;
      y2 = y1;
    }
    elems.push(
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${escapeXml(cmStroke)}" stroke-width="${sw * 0.85}" stroke-dasharray="6 2 1.5 2"/>`,
    );
    return `<g class="cad-center-line">${elems.join("")}</g>`;
  }

  // Generic symbol fallback
  if (c.length >= 2) {
    const cx = c[0];
    const cy = yFlip(c[1]);
    const label = String(
      e.properties?.label ??
        e.properties?.symbol ??
        e.properties?.roughness ??
        e.properties?.kind ??
        "",
    );
    elems.push(
      `<circle cx="${cx}" cy="${cy}" r="${Math.max(2, fontSize * 0.4)}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
    );
    if (label) {
      elems.push(
        `<text x="${cx + fontSize * 0.6}" y="${cy + fontSize * 0.3}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}">${escapeXml(label)}</text>`,
      );
    }
  }
  return `<g class="cad-symbol">${elems.join("")}</g>`;
}

/**
 * Render 2D entities to SVG. Coordinates are mm; Y is mathematical (up); flipped for SVG.
 */
export function entitiesToSvg(
  entities: readonly Entity2D[],
  options?: SvgRenderOptions,
): string {
  if (entities.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="1" y="1" width="98" height="98" fill="none" stroke="#999" stroke-dasharray="4 2"/><text x="50" y="50" text-anchor="middle" font-size="8" fill="#666">empty</text></svg>`;
  }

  validateTableRenderBudgets(entities, options);

  const bbox = options?.viewportBounds ?? computeBBox(entities);
  if (!bbox) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="10" y="50" font-size="8">no bounds</text></svg>`;
  }

  const rawW = Math.max(bbox.maxX - bbox.minX, 1e-6);
  const rawH = Math.max(bbox.maxY - bbox.minY, 1e-6);
  const span = Math.max(rawW, rawH);
  const pad = options?.viewportBounds ? 0 : Math.max(2, span * 0.03);
  const w = rawW + pad * 2;
  const h = rawH + pad * 2;
  const ox = bbox.minX - pad;
  const oy = bbox.minY - pad;
  const yFlip = makeYFlip(oy, h);

  const baseStroke = Math.max(0.25, Math.min(span * 0.0025, 20));
  const baseFontSize = Math.max(3.5, Math.min(span * 0.028, 120));
  const visualStyle = options?.visualStyle;

  const parts: string[] = [];
  for (const e of entities) {
    const c = e.coords;
    const strokeColor = resolveStrokeColor(e, options);
    const lwProp = typeof e.properties?.lineweight === "number" && e.properties.lineweight > 0
      ? e.properties.lineweight
      : undefined;
    const sw = lwProp ? Math.max(baseStroke, lwProp) : baseStroke;
    const dash = resolveDashArray(e);
    const dashAttr = dash ? ` stroke-dasharray="${dash}"` : "";
    const shapeFill = resolveFill(e, visualStyle, strokeColor);

    switch (e.type) {
      case "point": {
        if (c.length < 2) break;
        const px = c[0];
        const py = yFlip(c[1]);
        const pr = Math.max(1.2, baseStroke * 3);
        parts.push(
          `<circle cx="${px}" cy="${py}" r="${pr}" fill="${escapeXml(strokeColor)}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
        );
        break;
      }
      case "line": {
        if (c.length < 4) break;
        if (e.properties?.kind === "scale_bar_segment") {
          const segIdx = typeof e.properties?.segmentIndex === "number" ? e.properties.segmentIndex : 0;
          const x0 = Math.min(c[0], c[2]);
          const segW = Math.abs(c[2] - c[0]);
          const barH = Math.max(baseFontSize * 0.45, sw * 4);
          const sy = yFlip(c[1]) - barH / 2;
          const fill = segIdx % 2 === 0 ? "#111111" : "#ffffff";
          parts.push(
            `<rect x="${x0}" y="${sy}" width="${segW}" height="${barH}" fill="${fill}" stroke="#111111" stroke-width="${sw}"/>`,
          );
        } else {
          const lineStroke = e.properties?.kind === "coordinate_grid" ? "#aaaaaa" : strokeColor;
          parts.push(
            `<line x1="${c[0]}" y1="${yFlip(c[1])}" x2="${c[2]}" y2="${yFlip(c[3])}" stroke="${escapeXml(lineStroke)}" stroke-width="${sw}"${dashAttr} fill="none"/>`,
          );
        }
        break;
      }
      case "circle":
        if (c.length >= 3) {
          parts.push(
            `<circle cx="${c[0]}" cy="${yFlip(c[1])}" r="${c[2]}" fill="${escapeXml(shapeFill)}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
          );
        }
        break;
      case "arc":
        if (c.length >= 5) {
          const path = arcPath(c[0], c[1], c[2], c[3], c[4], yFlip);
          if (path) {
            parts.push(
              `<path d="${escapeXml(path)}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
            );
          }
        }
        break;
      case "rectangle": {
        if (c.length < 4) break;
        const x = c[0];
        const y = c[1];
        const width = c[2];
        const height = c[3];
        const ry =
          typeof e.properties?.cornerRadius === "number"
            ? e.properties.cornerRadius
            : 0;
        parts.push(
          `<rect x="${x}" y="${yFlip(y + height)}" width="${width}" height="${height}" rx="${ry}" fill="${escapeXml(shapeFill)}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
        );
        break;
      }
      case "ellipse":
        if (c.length >= 5) {
          parts.push(
            `<ellipse cx="${c[0]}" cy="${yFlip(c[1])}" rx="${c[2]}" ry="${c[3]}" fill="${escapeXml(shapeFill)}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr} transform="rotate(${(-c[4] * 180) / Math.PI} ${c[0]} ${yFlip(c[1])})"/>`,
          );
        }
        break;
      case "polygon": {
        const pts = coordsToPointString(c, yFlip);
        if (c.length < 2) break;
        const closed = e.properties?.closed !== false;
        if (closed) {
          parts.push(
            `<polygon points="${escapeXml(pts)}" fill="${escapeXml(shapeFill)}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
          );
        } else {
          parts.push(
            `<polyline points="${escapeXml(pts)}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
          );
        }
        break;
      }
      case "polyline": {
        const pts = coordsToPointString(c, yFlip);
        if (c.length < 2) break;
        if (e.closed) {
          parts.push(
            `<polygon points="${escapeXml(pts)}" fill="${escapeXml(shapeFill)}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
          );
        } else {
          parts.push(
            `<polyline points="${escapeXml(pts)}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
          );
        }
        break;
      }
      case "spline": {
        const pts = coordsToPointString(c, yFlip);
        if (c.length >= 2) {
          parts.push(
            `<polyline points="${escapeXml(pts)}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
          );
        }
        break;
      }
      case "leader":
      case "multileader": {
        if (c.length < 2) break;
        const pts = coordsToPointString(c, yFlip);
        const elems: string[] = [
          `<polyline points="${escapeXml(pts)}" fill="none" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"${dashAttr}/>`,
        ];
        if (c.length >= 4) {
          elems.push(
            arrowHeadSvg(
              c[0],
              yFlip(c[1]),
              c[2],
              yFlip(c[3]),
              Math.max(baseFontSize * 0.6, sw * 4.5),
              strokeColor,
            ),
          );
        }
        const label =
          typeof e.properties?.annotation === "string" && e.properties.annotation.length > 0
            ? e.properties.annotation
            : typeof e.properties?.content === "string" && e.properties.content.length > 0
              ? e.properties.content
              : "";
        if (label) {
          const lx = c[c.length - 2];
          const ly = yFlip(c[c.length - 1]);
          elems.push(
            `<text x="${lx + baseFontSize * 0.35}" y="${ly}" font-family="${FONT_FAMILY}" font-size="${baseFontSize}" fill="${escapeXml(strokeColor)}">${escapeXml(label)}</text>`,
          );
        }
        parts.push(`<g class="cad-${e.type}">${elems.join("")}</g>`);
        break;
      }
      case "text": {
        if (c.length < 2) break;
        const content = typeof e.properties?.content === "string" ? e.properties.content : "";
        const fontSize =
          typeof e.properties?.height === "number" && e.properties.height > 0
            ? e.properties.height
            : baseFontSize;
        const rotation =
          typeof e.properties?.rotation === "number" && Number.isFinite(e.properties.rotation)
            ? e.properties.rotation
            : 0;
        const px = c[0];
        const py = yFlip(c[1]);
        const rotAttr = rotation !== 0 ? ` transform="rotate(${-rotation} ${px} ${py})"` : "";
        const anchorAttr = e.properties?.kind === "north_arrow_label" ? ` text-anchor="middle" font-weight="bold"` : "";
        parts.push(
          `<text x="${px}" y="${py}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}"${anchorAttr}${rotAttr}>${escapeXml(content)}</text>`,
        );
        break;
      }
      case "mtext": {
        if (c.length < 2) break;
        const px = c[0];
        const py = yFlip(c[1]);
        const fontSize =
          typeof e.properties?.height === "number" && e.properties.height > 0
            ? e.properties.height
            : baseFontSize;
        const lineHeight = fontSize * 1.35;

        if (e.properties?.source === "pdf-underlay") {
          const filename = String(e.properties?.filename ?? "underlay.pdf");
          const pages = typeof e.properties?.pageCount === "number" ? `${e.properties.pageCount}p` : "";
          const bytes = typeof e.properties?.byteLength === "number" ? `${e.properties.byteLength}B` : "";
          const uw = typeof e.properties?.width === "number" && e.properties.width > 0 ? e.properties.width : 100;
          const uh = typeof e.properties?.height === "number" && e.properties.height > 0 ? e.properties.height : 70;
          const caption = [filename, pages, bytes].filter(Boolean).join(" | ");
          parts.push(
            `<g class="cad-pdf-underlay"><rect x="${px}" y="${py - uh}" width="${uw}" height="${uh}" fill="rgba(240,245,250,0.6)" stroke="#557799" stroke-width="${sw}" stroke-dasharray="4 2"/><text x="${px + uw / 2}" y="${py - uh / 2}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="#334455">${escapeXml(caption)}</text></g>`,
          );
          break;
        }

        const rawContent = typeof e.properties?.content === "string" ? e.properties.content : "";
        const lines = rawContent.split(/\r?\n/);

        if (e.properties?.kind === "legend") {
          const maxChars = Math.max(6, ...lines.map((l) => l.length));
          const boxW = Math.max(fontSize * 6, maxChars * fontSize * 0.72 + fontSize * 2);
          const boxH = Math.max(lineHeight * 1.5, lines.length * lineHeight + fontSize);
          const legendParts: string[] = [
            `<rect x="${px}" y="${py}" width="${boxW}" height="${boxH}" fill="#ffffff" stroke="#333333" stroke-width="${sw}"/>`,
          ];
          lines.forEach((line, idx) => {
            const ly = py + fontSize * 1.15 + idx * lineHeight;
            if (idx === 0) {
              legendParts.push(
                `<text x="${px + fontSize * 0.5}" y="${ly}" font-family="${FONT_FAMILY}" font-size="${fontSize}" font-weight="bold" fill="#111111">${escapeXml(line)}</text>`,
              );
            } else {
              const swSize = fontSize * 0.65;
              const palette = ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b"];
              const swatchColor = palette[(idx - 1) % palette.length];
              legendParts.push(
                `<rect x="${px + fontSize * 0.5}" y="${ly - swSize * 0.85}" width="${swSize}" height="${swSize}" fill="${swatchColor}" stroke="#333" stroke-width="${sw * 0.6}"/>`,
              );
              legendParts.push(
                `<text x="${px + fontSize * 1.4}" y="${ly}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="#222222">${escapeXml(line)}</text>`,
              );
            }
          });
          parts.push(`<g class="cad-legend">${legendParts.join("")}</g>`);
          break;
        }

        const tspans = lines
          .map(
            (line, i) =>
              `<tspan x="${px}" dy="${i === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`,
          )
          .join("");
        parts.push(
          `<text x="${px}" y="${py}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}">${tspans}</text>`,
        );
        break;
      }
      case "table": {
        if (c.length < 2) break;
        const px = c[0];
        const pyTop = yFlip(c[1]);
        const fontSize = Math.max(3, baseFontSize * 0.85);
        const { rows, cols, colW, rowH, cells, safety } = getTableLayout(e, fontSize);
        const totalW = cols * colW;
        const totalH = rows * rowH;
        assertTableSvgOutputBudget(safety, [strokeColor]);
        const tbl: string[] = [
          `<rect x="${px}" y="${pyTop}" width="${totalW}" height="${totalH}" fill="#ffffff" stroke="${escapeXml(strokeColor)}" stroke-width="${sw}"/>`,
        ];
        for (let r = 1; r < rows; r++) {
          const yLine = pyTop + r * rowH;
          tbl.push(
            `<line x1="${px}" y1="${yLine}" x2="${px + totalW}" y2="${yLine}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw * 0.8}"/>`,
          );
        }
        for (let col = 1; col < cols; col++) {
          const xLine = px + col * colW;
          tbl.push(
            `<line x1="${xLine}" y1="${pyTop}" x2="${xLine}" y2="${pyTop + totalH}" stroke="${escapeXml(strokeColor)}" stroke-width="${sw * 0.8}"/>`,
          );
        }
        for (let r = 0; r < rows; r++) {
          for (let col = 0; col < cols; col++) {
            const val = tableCellText(cells[r]?.[col]);
            if (val.length > 0) {
              const tx = px + col * colW + fontSize * 0.35;
              const ty = pyTop + r * rowH + rowH * 0.68;
              tbl.push(
                `<text x="${tx}" y="${ty}" font-family="${FONT_FAMILY}" font-size="${fontSize}" fill="${escapeXml(strokeColor)}">${escapeXml(val)}</text>`,
              );
            }
          }
        }
        parts.push(`<g class="cad-table">${tbl.join("")}</g>`);
        break;
      }
      case "dimension":
        parts.push(renderDimensionSvg(e, yFlip, strokeColor, sw, baseFontSize));
        break;
      case "symbol":
        parts.push(renderSymbolSvg(e, yFlip, strokeColor, sw, baseFontSize));
        break;
      case "viewport": {
        if (c.length < 2) break;
        const vx = c[0];
        const vy = c[1];
        const vw = c.length >= 4 ? c[2] : 100;
        const vh = c.length >= 4 ? c[3] : 100;
        const topY = yFlip(vy + vh);
        const vpName = String(e.properties?.name ?? "Viewport");
        const vpType = typeof e.properties?.viewType === "string" ? ` (${e.properties.viewType})` : "";
        parts.push(
          `<g class="cad-viewport"><rect x="${vx}" y="${topY}" width="${vw}" height="${vh}" fill="none" stroke="#666699" stroke-width="${sw}" stroke-dasharray="4 2"/><text x="${vx + baseFontSize * 0.4}" y="${topY + baseFontSize * 1.1}" font-family="${FONT_FAMILY}" font-size="${baseFontSize * 0.9}" fill="#444466">${escapeXml(`${vpName}${vpType}`)}</text></g>`,
        );
        break;
      }
      default:
        break;
    }
  }

  const inner = parts.join("\n  ");
  if (options?.viewportBounds) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${ox} 0 ${w} ${h}">\n  <defs><clipPath id="cad-vp-clip"><rect x="${ox}" y="0" width="${w}" height="${h}"/></clipPath></defs>\n  <g clip-path="url(#cad-vp-clip)">\n  ${inner}\n  </g>\n</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${ox} 0 ${w} ${h}">\n  ${inner}\n</svg>`;
}
