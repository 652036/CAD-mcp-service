import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, NewEntity2D } from "../core/types.js";
import * as StepParser from "../parsers/StepParser.js";
import * as StlParser from "../parsers/StlParser.js";
import { importDxfToSceneData } from "../parsers/dxfImport.js";
import { exportDxfSelection } from "../parsers/dxfWriter.js";
import type { CadSession } from "../session/index.js";
import {
  assertInlineByteLimit,
  decodeInlineBinaryBounded,
  decodeInlineTextBounded,
  readFileBounded,
  readTextFileBounded,
} from "../utils/boundedRead.js";
import { capEntityIds, capSkippedIds, DEFAULT_LAYER, ensureLayerForCreate, getLayerColorMap, toolError, unescapeXml } from "../utils/common.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import {
  buildBinaryExportPayload,
  buildTextExportPayload,
  createBinaryExportOptionsSchema,
  createDiskExportOptionsSchema,
} from "./exportPayload.js";
import { mcpJson } from "./mcpJson.js";

type Matrix2D = [number, number, number, number, number, number];
type InputArgs = { content?: string; path?: string; encoding?: "utf8" | "base64" };
type DwgToolName = "dwg2dxf" | "dxf2dwg";
type DwgToolBinaries = { dwg2dxf?: string; dxf2dwg?: string };
type DwgToolCacheEntry = { value: string | undefined; expiresAt: number };

const PATH_PROBE_BATCH_SIZE = 8;
const DWG_TOOL_CACHE_MAX_ENTRIES = 32;
const DWG_TOOL_CACHE_TTL_MS = 30_000;
const dwgToolCache = new Map<string, DwgToolCacheEntry>();
const dwgToolInFlight = new Map<string, Promise<string | undefined>>();

const IDENTITY: Matrix2D = [1, 0, 0, 1, 0, 0];
const SVG_SKIP = new Set(["defs", "clippath", "mask", "style", "title", "desc", "metadata", "script", "marker", "pattern", "lineargradient", "radialgradient", "filter"]);

export const IO_TOOL_NAMES = [
  "import_step", "import_iges", "import_stl", "import_obj", "import_svg", "import_pdf_as_underlay",
  "export_step", "export_iges", "export_stl", "export_obj", "export_svg", "export_gltf", "export_3mf",
  "import_dwg", "export_dwg", "dwg_tools_status",
] as const;

async function loadInput(args: InputArgs): Promise<string> {
  if (args.path) return readTextFileBounded(await resolveAllowedReadPath(args.path), { label: "CAD input file" });
  if (!args.content) throw new Error("Either path or content is required");
  return decodeInlineTextBounded(args.content, { encoding: args.encoding, label: "CAD inline content" });
}

async function loadBinaryInput(args: InputArgs): Promise<Buffer> {
  if (args.path) return readFileBounded(await resolveAllowedReadPath(args.path), { label: "CAD binary input file" });
  if (!args.content) throw new Error("Either path or content is required");
  assertInlineByteLimit(args.content, { label: "CAD binary inline content" });
  if (args.encoding === "base64") {
    return decodeInlineBinaryBounded(args.content, { encoding: "base64", label: "CAD binary inline content" });
  }
  if (!args.content.startsWith("%PDF-") && /^[A-Za-z0-9+/=\r\n]+$/.test(args.content.trim())) {
    const dec = decodeInlineBinaryBounded(args.content.trim(), { encoding: "base64", label: "CAD binary inline content" });
    if (dec.subarray(0, 5).toString("ascii") === "%PDF-") return dec;
  }
  return decodeInlineBinaryBounded(args.content, { encoding: "latin1", label: "CAD binary inline content" });
}

function collectEntities(session: CadSession, ids?: string[]): Entity[] {
  const layers = session.sceneGraph.getLayers(), set = ids?.length ? new Set(ids) : null;
  return session.sceneGraph.listEntities().filter((e) => set ? set.has(e.id) : layers.get(e.layer ?? DEFAULT_LAYER)?.visible !== false);
}

// --- SVG 2D affine transforms & parser ---

const mulMat = (a: Matrix2D, b: Matrix2D): Matrix2D => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];
const applyMat = (m: Matrix2D, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const svgNum = (v: string | undefined, fb = 0) => { const n = v === undefined ? NaN : Number.parseFloat(v); return Number.isFinite(n) ? n : fb; };
const svgNums = (raw: string | undefined) => (raw?.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? []).map(Number).filter(Number.isFinite);

function parseSvgAttrs(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tagContent.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1].toLowerCase()] = unescapeXml(m[2] ?? m[3] ?? "");
  return attrs;
}

function parseSvgTransform(transform: string | undefined): Matrix2D {
  if (!transform?.trim()) return IDENTITY;
  let mat: Matrix2D = IDENTITY;
  for (const m of transform.matchAll(/([a-zA-Z]+)\s*\(([^)]*)\)/g)) {
    const fn = m[1].toLowerCase(), n = svgNums(m[2]);
    let op: Matrix2D | null = null;
    if (fn === "translate") op = [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0];
    else if (fn === "scale") op = [n[0] ?? 1, 0, 0, n.length >= 2 ? n[1] : (n[0] ?? 1), 0, 0];
    else if (fn === "rotate") {
      const r = ((n[0] ?? 0) * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r), rot: Matrix2D = [cos, sin, -sin, cos, 0, 0];
      op = n.length >= 3 ? mulMat(mulMat([1, 0, 0, 1, n[1], n[2]], rot), [1, 0, 0, 1, -n[1], -n[2]]) : rot;
    } else if (fn === "skewx") op = [1, 0, Math.tan(((n[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
    else if (fn === "skewy") op = [1, Math.tan(((n[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
    else if (fn === "matrix" && n.length >= 6) op = [n[0], n[1], n[2], n[3], n[4], n[5]];
    if (op) mat = mulMat(mat, op);
  }
  return mat;
}

function transformEllipseGeometry(cx: number, cy: number, rx: number, ry: number, mat: Matrix2D, yToMath: (y: number) => number, flipY: boolean) {
  const [tcx, tcySvg] = applyMat(mat, cx, cy), tcy = yToMath(tcySvg);
  if (Math.abs(mat[1]) < 1e-9 && Math.abs(mat[2]) < 1e-9) {
    const srx = Math.abs(mat[0]) * rx, sry = Math.abs(mat[3]) * ry;
    return { cx: tcx, cy: tcy, rx: srx, ry: sry, rot: 0, isCircle: Math.abs(srx - sry) <= 1e-6 * Math.max(srx, sry, 1) };
  }
  const fy = flipY ? -1 : 1, ux = mat[0] * rx, uy = fy * mat[1] * rx, vx = mat[2] * ry, vy = fy * mat[3] * ry;
  const s11 = ux * ux + vx * vx, s12 = ux * uy + vx * vy, s22 = uy * uy + vy * vy;
  const tr = s11 + s22, diff = s11 - s22, disc = Math.hypot(diff, 2 * s12);
  const r1 = Math.sqrt(Math.max(0, (tr + disc) / 2)), r2 = Math.sqrt(Math.max(0, (tr - disc) / 2));
  const rot = Math.abs(s12) < 1e-12 && diff >= 0 ? 0 : 0.5 * Math.atan2(2 * s12, diff);
  return { cx: tcx, cy: tcy, rx: r1, ry: r2, rot, isCircle: Math.abs(r1 - r2) <= 1e-6 * Math.max(r1, r2, 1) };
}

function parseSvgPathToEntities(d: string, mat: Matrix2D, yToMath: (y: number) => number, flipY: boolean, props?: Record<string, unknown>): NewEntity2D[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens?.length) return [];
  const entities: NewEntity2D[] = [];
  const toCad = (x: number, y: number): [number, number] => { const [tx, ty] = applyMat(mat, x, y); return [tx, yToMath(ty)]; };
  const scaleX = Math.hypot(mat[0], mat[1]), scaleY = Math.hypot(mat[2], mat[3]), det = mat[0] * mat[3] - mat[1] * mat[2];
  const isUniformSim = scaleX > 1e-9 && Math.abs(scaleX - scaleY) <= 1e-5 * Math.max(scaleX, scaleY) && Math.abs(mat[0] * mat[2] + mat[1] * mat[3]) <= 1e-5 * scaleX * scaleY;

  let idx = 0, cmd = "", cx = 0, cy = 0, startX = 0, startY = 0, pts: number[] = [];
  const pushPt = (x: number, y: number) => pts.push(...toCad(x, y));
  const next = () => { const v = Number(tokens[idx++]); return Number.isFinite(v) ? v : 0; };
  const isCommand = (token: string): boolean => /^[a-zA-Z]$/.test(token);
  const hasNum = () => idx < tokens.length && !isCommand(tokens[idx]);
  const copyProps = () => (props ? { properties: { ...props } } : {});
  const flush = (closed: boolean) => {
    if (pts.length >= 4) entities.push(pts.length === 4 && !closed ? { type: "line", coords: [...pts], ...copyProps() } : ({ type: "polyline", coords: [...pts], closed, ...copyProps() } as unknown as NewEntity2D));
    pts = [];
  };

  while (idx < tokens.length) {
    const iterationStart = idx;
    if (isCommand(tokens[idx])) cmd = tokens[idx++];
    else if (!cmd) throw new Error(`Invalid SVG path data: unexpected numeric token "${tokens[idx]}".`);
    const rel = cmd === cmd.toLowerCase(), ox = () => (rel ? cx : 0), oy = () => (rel ? cy : 0);
    const up = cmd.toUpperCase();
    if (up === "M" || up === "L") {
      if (up === "M") { flush(false); cx = ox() + next(); cy = oy() + next(); startX = cx; startY = cy; pushPt(cx, cy); cmd = rel ? "l" : "L"; }
      while (hasNum()) { cx = ox() + next(); cy = oy() + next(); pushPt(cx, cy); }
    } else if (up === "H") { while (hasNum()) { cx = ox() + next(); pushPt(cx, cy); } }
    else if (up === "V") { while (hasNum()) { cy = oy() + next(); pushPt(cx, cy); } }
    else if (up === "C" || up === "Q") {
      while (hasNum()) {
        const x1 = ox() + next(), y1 = oy() + next();
        const x2 = up === "C" ? ox() + next() : x1, y2 = up === "C" ? oy() + next() : y1;
        const x = ox() + next(), y = oy() + next(), steps = up === "C" ? 8 : 6;
        for (let s = 1; s <= steps; s++) {
          const t = s / steps, m = 1 - t;
          pushPt(
            up === "C" ? m ** 3 * cx + 3 * m ** 2 * t * x1 + 3 * m * t ** 2 * x2 + t ** 3 * x : m ** 2 * cx + 2 * m * t * x1 + t ** 2 * x,
            up === "C" ? m ** 3 * cy + 3 * m ** 2 * t * y1 + 3 * m * t ** 2 * y2 + t ** 3 * y : m ** 2 * cy + 2 * m * t * y1 + t ** 2 * y,
          );
        }
        cx = x; cy = y;
      }
    } else if (up === "A") {
      while (hasNum()) {
        const rx = Math.abs(next()), ry = Math.abs(next()); next();
        const largeArc = next() !== 0, sweep = next() !== 0, x = ox() + next(), y = oy() + next();
        if (rx > 0 && Math.abs(rx - ry) < 1e-3 && pts.length === 2 && isUniformSim) {
          const [mx0, my0] = toCad(cx, cy), [mx1, my1] = toCad(x, y);
          const dx = mx1 - mx0, dy = my1 - my0, chord = Math.hypot(dx, dy), rScaled = rx * scaleX;
          if (chord > 1e-6 && chord <= 2 * rScaled + 1e-4) {
            const r = Math.max(rScaled, chord / 2), h = Math.sqrt(Math.max(0, r * r - (chord / 2) ** 2));
            const ccw = (det >= 0) === (flipY ? !sweep : sweep), sign = ccw !== largeArc ? 1 : -1;
            const cX = (mx0 + mx1) / 2 + sign * h * (-dy / chord), cY = (my0 + my1) / 2 + sign * h * (dx / chord);
            const a0 = Math.atan2(my0 - cY, mx0 - cX), a1 = Math.atan2(my1 - cY, mx1 - cX);
            entities.push({ type: "arc", coords: ccw ? [cX, cY, r, a0, a1] : [cX, cY, r, a1, a0], ...copyProps() });
            cx = x; cy = y; pts = [...toCad(cx, cy)];
            continue;
          }
        }
        cx = x; cy = y; pushPt(cx, cy);
      }
    } else if (up === "Z") { cx = startX; cy = startY; flush(true); cmd = ""; }
    else while (hasNum()) idx++;
    if (idx <= iterationStart) {
      throw new Error(`Invalid SVG path data: command "${cmd}" did not consume input.`);
    }
  }
  flush(false);
  return entities;
}

function findTagEnd(src: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === ">") return i;
  }
  return -1;
}

export function parseSvgContent(svgText: string): NewEntity2D[] {
  if (typeof svgText !== "string" || !svgText.trim()) throw new Error("SVG content is empty.");
  if (!/<svg\b/i.test(svgText)) throw new Error("Invalid SVG content: missing <svg> root element.");
  const cleaned = svgText.replace(/<!--[\s\S]*?-->/g, "");
  let vbMinY = 0, vbHeight: number | undefined;
  const svgOpen = cleaned.match(/<svg\b([^>]*)>/i);
  if (svgOpen) {
    const sa = parseSvgAttrs(svgOpen[1]), vb = sa.viewbox ? svgNums(sa.viewbox) : [];
    if (vb.length >= 4 && vb[3] > 0) { vbMinY = vb[1]; vbHeight = vb[3]; }
    else if (sa.height) { const h = svgNum(sa.height, 0); if (h > 0) vbHeight = h; }
  }
  const flipY = vbHeight !== undefined, yToMath = (ySvg: number) => (vbHeight !== undefined ? vbMinY + vbHeight - ySvg : ySvg);
  const entities: NewEntity2D[] = [], ctmStack: Matrix2D[] = [IDENTITY], styleStack: Array<{ stroke?: string; strokeWidth?: string }> = [{}];
  let skipDepth = 0, pos = 0;

  const styleFromAttrs = (attrs: Record<string, string>): Record<string, unknown> => {
    const inh = styleStack[styleStack.length - 1], props: Record<string, unknown> = { source: "svg-import" };
    const stroke = attrs.stroke ?? inh.stroke;
    if (stroke && stroke !== "none") props.color = stroke;
    const sw = svgNum(attrs["stroke-width"] ?? inh.strokeWidth, 0);
    if (sw > 0) props.lineweight = sw;
    return props;
  };

  while (pos < cleaned.length) {
    const lt = cleaned.indexOf("<", pos);
    if (lt === -1) break;
    if (cleaned.startsWith("<![CDATA[", lt)) { const e = cleaned.indexOf("]]>", lt + 9); pos = e === -1 ? cleaned.length : e + 3; continue; }
    if (cleaned.startsWith("<?", lt) || cleaned.startsWith("<!", lt)) { const g = cleaned.indexOf(">", lt + 2); pos = g === -1 ? cleaned.length : g + 1; continue; }
    const gt = findTagEnd(cleaned, lt + 1);
    if (gt === -1) break;
    const rawTag = cleaned.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const close = rawTag.slice(1).trim().split(/\s+/)[0].toLowerCase();
      if (skipDepth > 0) { if (SVG_SKIP.has(close)) skipDepth--; }
      else if (close === "g" || close === "svg" || close === "a") {
        if (ctmStack.length > 1) ctmStack.pop();
        if (styleStack.length > 1) styleStack.pop();
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/"), body = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag;
    const nameMatch = body.match(/^([a-zA-Z_:][\w:.-]*)/);
    if (!nameMatch) continue;
    const tag = nameMatch[1].toLowerCase();
    if (SVG_SKIP.has(tag)) { if (!selfClosing) skipDepth++; continue; }
    if (skipDepth > 0) continue;

    const a = parseSvgAttrs(body.slice(nameMatch[0].length));
    if (tag === "g" || tag === "svg" || tag === "a") {
      if (!selfClosing) {
        ctmStack.push(mulMat(ctmStack[ctmStack.length - 1], parseSvgTransform(a.transform)));
        const ps = styleStack[styleStack.length - 1];
        styleStack.push({ stroke: a.stroke ?? ps.stroke, strokeWidth: a["stroke-width"] ?? ps.strokeWidth });
      }
      continue;
    }

    const mat = mulMat(ctmStack[ctmStack.length - 1], parseSvgTransform(a.transform));
    const toCad = (x: number, y: number): [number, number] => { const [tx, ty] = applyMat(mat, x, y); return [tx, yToMath(ty)]; };

    if (tag === "line") {
      entities.push({ type: "line", coords: [...toCad(svgNum(a.x1), svgNum(a.y1)), ...toCad(svgNum(a.x2), svgNum(a.y2))], properties: styleFromAttrs(a) });
    } else if (tag === "rect") {
      const x = svgNum(a.x), y = svgNum(a.y), w = svgNum(a.width), h = svgNum(a.height);
      if (w <= 0 || h <= 0) continue;
      const props = styleFromAttrs(a);
      if (Math.abs(mat[1]) < 1e-9 && Math.abs(mat[2]) < 1e-9) {
        const [x0, y0] = toCad(x, y), [x1, y1] = toCad(x + w, y + h), rw = Math.abs(x1 - x0), rh = Math.abs(y1 - y0);
        if (rw > 0 && rh > 0) {
          const rx = svgNum(a.rx ?? a.ry, 0), sf = Math.min(Math.abs(mat[0]), Math.abs(mat[3]));
          if (rx > 0 && sf > 0) props.cornerRadius = rx * sf;
          entities.push({ type: "rectangle", coords: [Math.min(x0, x1), Math.min(y0, y1), rw, rh], properties: props });
        }
      } else {
        entities.push({ type: "polygon", coords: [...toCad(x, y), ...toCad(x + w, y), ...toCad(x + w, y + h), ...toCad(x, y + h)], properties: { ...props, closed: true } });
      }
    } else if (tag === "circle" || tag === "ellipse") {
      const rx = svgNum(tag === "circle" ? a.r : a.rx), ry = svgNum(tag === "circle" ? a.r : a.ry);
      if (rx <= 0 || ry <= 0) continue;
      const g = transformEllipseGeometry(svgNum(a.cx), svgNum(a.cy), rx, ry, mat, yToMath, flipY);
      if (g.rx > 0 && g.ry > 0) {
        entities.push(tag === "circle" && g.isCircle
          ? { type: "circle", coords: [g.cx, g.cy, (g.rx + g.ry) / 2], properties: styleFromAttrs(a) }
          : { type: "ellipse", coords: [g.cx, g.cy, g.rx, g.ry, g.rot], properties: styleFromAttrs(a) });
      }
    } else if (tag === "polygon" || tag === "polyline") {
      const raw = svgNums(a.points);
      if (raw.length < (tag === "polygon" ? 6 : 4)) continue;
      const coords: number[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) coords.push(...toCad(raw[i], raw[i + 1]));
      entities.push(tag === "polygon"
        ? { type: "polygon", coords, properties: { ...styleFromAttrs(a), closed: true } }
        : ({ type: "polyline", coords, closed: false, properties: styleFromAttrs(a) } as NewEntity2D));
    } else if (tag === "path" && a.d) {
      entities.push(...parseSvgPathToEntities(a.d, mat, yToMath, flipY, styleFromAttrs(a)));
    } else if (tag === "text" && !selfClosing) {
      const closeRe = /<\/text\s*>/gi;
      closeRe.lastIndex = pos;
      const cm = closeRe.exec(cleaned), inner = cm ? cleaned.slice(pos, cm.index) : "";
      pos = cm ? cm.index + cm[0].length : cleaned.length;
      const tspans = [...inner.matchAll(/<tspan\b[^>]*>([\s\S]*?)<\/tspan>/gi)];
      const content = tspans.length ? tspans.map((t) => unescapeXml(t[1].replace(/<[^>]+>/g, ""))).join("\n") : unescapeXml(inner.replace(/<[^>]+>/g, "")).trim();
      if (!content) continue;
      const [x, y] = toCad(svgNum(a.x), svgNum(a.y));
      const height = (svgNum(a["font-size"], 4) || 4) * (Math.hypot(mat[2], mat[3]) || 1);
      const rotation = (Math.atan2((flipY ? -1 : 1) * mat[1], mat[0]) * 180) / Math.PI;
      entities.push(content.includes("\n")
        ? { type: "mtext", coords: [x, y], properties: { ...styleFromAttrs(a), content, height, width: Math.max(20, height * 15), rotation } }
        : { type: "text", coords: [x, y], properties: { ...styleFromAttrs(a), content, height, rotation } });
    }
  }
  return entities;
}

export function parsePdfUnderlayMetadata(pdfBuffer: Buffer, sourcePath?: string) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.byteLength < 8) throw new Error("Invalid PDF input: buffer is too small.");
  const hdr = pdfBuffer.subarray(0, Math.min(1024, pdfBuffer.byteLength)).toString("latin1").match(/%PDF-(\d+\.\d+)/);
  if (!hdr) throw new Error("Invalid PDF file: missing %PDF- header.");
  const full = pdfBuffer.toString("latin1");
  const pageCount = full.match(/\/Type\s*\/Page\b(?!s)/g)?.length || Number.parseInt(full.match(/\/Type\s*\/Pages\b[\s\S]{0,200}?\/Count\s+(\d+)/)?.[1] ?? "1", 10) || 1;
  const mb = full.match(/\/MediaBox\s*\[\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*\]/);
  const nums = mb ? [1, 2, 3, 4].map((i) => Number.parseFloat(mb[i])) : null;
  const mediaBox: [number, number, number, number] | null = nums && nums.every(Number.isFinite) ? [nums[0], nums[1], nums[2], nums[3]] : null;
  const widthMm = mediaBox ? Number(((mediaBox[2] - mediaBox[0]) * (25.4 / 72)).toFixed(2)) : 210;
  const heightMm = mediaBox ? Number(((mediaBox[3] - mediaBox[1]) * (25.4 / 72)).toFixed(2)) : 297;
  const filename = sourcePath ? path.basename(sourcePath) : "underlay.pdf", byteLength = pdfBuffer.byteLength, pdfVersion = hdr[1];
  const entity: NewEntity2D = {
    type: "mtext", coords: [0, 0],
    properties: {
      source: "pdf-underlay", filename, path: sourcePath, pdfVersion, pageCount, byteLength, mediaBox, width: widthMm, height: heightMm,
      content: `PDF Underlay: ${filename} (${pageCount} page${pageCount === 1 ? "" : "s"}, ${byteLength} bytes)`,
    },
  };
  return { entity, metadata: { filename, pdfVersion, byteLength, pageCount, mediaBox, widthMm, heightMm } };
}

function validateConverterPath(filePath: string, label: string): string {
  if (!filePath || filePath.trim().length === 0) {
    throw new Error(`Invalid ${label}: path must not be empty.`);
  }
  if (filePath.includes("\0")) {
    throw new Error(`Invalid ${label}: path must not contain NUL bytes.`);
  }
  if (filePath.startsWith("-")) {
    throw new Error(`Invalid ${label}: path must not start with '-'. Use './${filePath}' for filenames beginning with '-'.`);
  }
  const resolved = path.resolve(filePath);
  if (resolved.startsWith("-")) {
    throw new Error(`Invalid ${label}: resolved path must not start with '-'.`);
  }
  return resolved;
}

export const DEFAULT_CONVERTER_TIMEOUT_MS = 30_000;
export const CONVERTER_MAX_OUTPUT_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_CONVERTER_KILL_GRACE_MS = 5_000;

export interface RunConverterOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  killGraceMs?: number;
}

function getConfiguredConverterTimeoutMs(): number {
  const raw = process.env.CAD_MCP_CONVERTER_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_CONVERTER_TIMEOUT_MS;
}

export function runConverter(
  binary: string,
  inputPath: string,
  outputPath: string,
  options: RunConverterOptions = {},
): Promise<void> {
  let resolvedInput: string;
  let resolvedOutput: string;
  try {
    resolvedInput = validateConverterPath(inputPath, "converter input path");
    resolvedOutput = validateConverterPath(outputPath, "converter output path");
  } catch (err) {
    return Promise.reject(err);
  }
  const timeoutMs = options.timeoutMs ?? getConfiguredConverterTimeoutMs();
  const maxOutputBytes = options.maxOutputBytes ?? CONVERTER_MAX_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? DEFAULT_CONVERTER_KILL_GRACE_MS;

  return new Promise((resolve, reject) => {
    const p = spawn(binary, ["-o", resolvedOutput, "--", resolvedInput], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const appendCapped = (chunk: Buffer | string, current: string, currentBytes: number): [string, number, boolean] => {
      if (currentBytes >= maxOutputBytes) return [current, currentBytes, true];
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const remaining = maxOutputBytes - currentBytes;
      if (buf.byteLength <= remaining) {
        return [current + buf.toString("utf8"), currentBytes + buf.byteLength, false];
      }
      return [current + buf.subarray(0, remaining).toString("utf8"), maxOutputBytes, true];
    };

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (err) reject(err);
      else resolve();
    };

    const finishTimedOut = () => {
      if (settled) return;
      // A converter can leave inherited pipes open after it exits.
      p.stdout.destroy();
      p.stderr.destroy();
      finish(new Error(`${path.basename(binary)} timed out after ${timeoutMs} ms`));
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (p.exitCode !== null || p.signalCode !== null) {
        finishTimedOut();
        return;
      }
      killTimer = setTimeout(() => {
        try { p.kill("SIGKILL"); } catch { /* process may already have exited */ }
      }, killGraceMs);
      killTimer.unref?.();
      try { p.kill("SIGTERM"); } catch { /* process may already have exited */ }
    }, timeoutMs);
    timeoutTimer.unref?.();

    p.stdout.on("data", (c: Buffer | string) => {
      const [next, bytes, trunc] = appendCapped(c, stdout, stdoutBytes);
      stdout = next;
      stdoutBytes = bytes;
      if (trunc) stdoutTruncated = true;
    });
    p.stderr.on("data", (c: Buffer | string) => {
      const [next, bytes, trunc] = appendCapped(c, stderr, stderrBytes);
      stderr = next;
      stderrBytes = bytes;
      if (trunc) stderrTruncated = true;
    });
    p.on("error", (err: NodeJS.ErrnoException) => {
      // A failed signal must not cancel escalation.
      if (timedOut) return;
      if (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EACCES") evictCachedDwgBinary(binary);
      finish(err);
    });
    p.on("exit", () => {
      if (timedOut) finishTimedOut();
    });
    p.on("close", (code, signal) => {
      if (timedOut) {
        finishTimedOut();
        return;
      }
      if (code === 0) {
        finish();
        return;
      }
      const stderrText = stderr.trim() + (stderrTruncated ? " [truncated]" : "");
      const stdoutText = stdout.trim() + (stdoutTruncated ? " [truncated]" : "");
      const detail = stderrText || stdoutText;
      const exitInfo = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
      finish(new Error(`${path.basename(binary)} exited with ${exitInfo}${detail ? `: ${detail}` : ""}`));
    });
  });
}

function getDwgToolCacheKey(name: DwgToolName): string {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const pathExtEnv = process.env.PATHEXT ?? "";
  return `${process.platform}\0${process.cwd()}\0${pathEnv}\0${pathExtEnv}\0${name}`;
}

function setDwgToolCacheEntry(key: string, value: string | undefined): void {
  if (dwgToolCache.has(key)) {
    dwgToolCache.delete(key);
  } else if (dwgToolCache.size >= DWG_TOOL_CACHE_MAX_ENTRIES) {
    const oldestKey = dwgToolCache.keys().next().value;
    if (oldestKey !== undefined) dwgToolCache.delete(oldestKey);
  }
  dwgToolCache.set(key, {
    value,
    expiresAt: Date.now() + DWG_TOOL_CACHE_TTL_MS,
  });
}

function evictCachedDwgBinary(binary: string): void {
  for (const [key, entry] of dwgToolCache.entries()) {
    if (entry.value === binary) dwgToolCache.delete(key);
  }
}

async function isExecutableFile(filePath: string, isWin: boolean): Promise<boolean> {
  try {
    await access(filePath, isWin ? fsConstants.F_OK : fsConstants.X_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function findExecutableInPath(name: string): Promise<string | undefined> {
  const isWin = process.platform === "win32";
  const rawDirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter);
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const rawDir of rawDirs) {
    const dir = isWin ? rawDir.replace(/^"(.*)"$/, "$1") : rawDir;
    if (!dir) continue;
    const dedupKey = isWin ? dir.toLowerCase() : dir;
    if (seenDirs.has(dedupKey)) continue;
    seenDirs.add(dedupKey);
    dirs.push(dir);
  }

  let cands: string[];
  if (path.extname(name)) {
    cands = [name];
  } else if (isWin) {
    const rawExts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim()).filter(Boolean);
    const seenExts = new Set<string>();
    cands = [];
    for (const ext of rawExts) {
      const extKey = ext.toLowerCase();
      if (seenExts.has(extKey)) continue;
      seenExts.add(extKey);
      cands.push(`${name}${ext}`);
    }
    cands.push(name);
  } else {
    cands = [name];
  }

  const fullPaths: string[] = [];
  for (const dir of dirs) {
    for (const c of cands) {
      fullPaths.push(path.resolve(dir, c));
    }
  }

  for (let i = 0; i < fullPaths.length; i += PATH_PROBE_BATCH_SIZE) {
    const batch = fullPaths.slice(i, i + PATH_PROBE_BATCH_SIZE);
    const matches = await Promise.all(batch.map((candidate) => isExecutableFile(candidate, isWin)));
    const hitIndex = matches.findIndex(Boolean);
    if (hitIndex !== -1) return batch[hitIndex];
  }
  return undefined;
}

async function detectDwgTool(name: DwgToolName, refresh = false): Promise<string | undefined> {
  const key = getDwgToolCacheKey(name);
  const pending = dwgToolInFlight.get(key);
  if (pending) return pending;

  const cached = refresh ? undefined : dwgToolCache.get(key);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      dwgToolCache.delete(key);
      dwgToolCache.set(key, cached);
      return cached.value;
    }
    dwgToolCache.delete(key);
  }

  const lookup = (async () => {
    try {
      const found = await findExecutableInPath(name);
      setDwgToolCacheEntry(key, found);
      return found;
    } finally {
      dwgToolInFlight.delete(key);
    }
  })();
  dwgToolInFlight.set(key, lookup);
  return lookup;
}

export async function detectDwgTools({ refresh = false }: { refresh?: boolean } = {}): Promise<DwgToolBinaries> {
  const [dwg2dxf, dxf2dwg] = await Promise.all([
    detectDwgTool("dwg2dxf", refresh),
    detectDwgTool("dxf2dwg", refresh),
  ]);
  const out: DwgToolBinaries = {};
  if (dwg2dxf) out.dwg2dxf = dwg2dxf;
  if (dxf2dwg) out.dxf2dwg = dxf2dwg;
  return out;
}

const getDwgInstallHint = () => process.platform === "win32"
  ? "Install LibreDWG on Windows (e.g. via MSYS2 `pacman -S mingw-w64-x86_64-libredwg` or download/build from https://github.com/LibreDWG/libredwg) and ensure `dwg2dxf.exe` and `dxf2dwg.exe` are on your system PATH."
  : "Install LibreDWG (e.g. `apt install libredwg-tools` on Linux, `brew install libredwg` on macOS, or build from https://github.com/LibreDWG/libredwg) and ensure `dwg2dxf` and `dxf2dwg` are on PATH.";

// --- Tool Registration ---

export function registerIoTools(server: McpServer, session: CadSession): void {
  const createInputSchema = (formatLabel: string) => ({
    content: z.string().optional().describe(`Inline ${formatLabel} content string (UTF-8 or Base64 depending on encoding).`),
    path: z.string().optional().describe(`Local file path to read ${formatLabel} data from (alternative to content).`),
    encoding: z.enum(["utf8", "base64"]).optional().describe('Encoding of inline content: "utf8" (default) or "base64".'),
  });
  const createExportSchema = (formatLabel: string) => ({
    entity_ids: z.array(z.string()).optional().describe(`Optional subset of entity IDs to export to ${formatLabel} (defaults to all visible matching entities).`),
    path: z.string().optional().describe(`Optional destination file path to write the ${formatLabel} output to disk.`),
  });

  const imports: Array<[string, string, string, (args: InputArgs) => Promise<unknown[]>]> = [
    ["import_step", "STEP", "Import STEP content.", async (a) => StepParser.parseStepContentAsync(await loadInput(a), session.geometryEngine)],
    ["import_iges", "IGES", "Import IGES content.", async (a) => StepParser.parseIgesContentAsync(await loadInput(a), session.geometryEngine)],
    ["import_obj", "OBJ", "Import OBJ content.", async (a) => StlParser.parseObjContent(await loadInput(a))],
    ["import_svg", "SVG", "Import SVG content.", async (a) => parseSvgContent(await loadInput(a))],
    ["import_stl", "STL", "Import ASCII or binary STL content into 3D entities.", async (a) => StlParser.parseStlLikeContent(
      a.path
        ? await readFileBounded(await resolveAllowedReadPath(a.path), { label: "STL file" })
        : !a.content
          ? (() => { throw new Error("Either path or content is required"); })()
          : a.encoding === "base64"
            ? decodeInlineBinaryBounded(a.content, { encoding: "base64", label: "STL inline content" })
            : decodeInlineTextBounded(a.content, { encoding: "utf8", label: "STL inline content" }),
    )],
  ];
  for (const [name, formatLabel, description, loader] of imports) {
    server.registerTool(name, { description, inputSchema: createInputSchema(formatLabel) }, async (args) => {
      try {
        const ids = (await loader(args)).map((e) => {
          const rec = e as { layer?: string };
          if (rec.layer) ensureLayerForCreate(session.sceneGraph, rec.layer);
          return session.sceneGraph.addEntity(e as never);
        });
        return mcpJson({ success: true, ...capEntityIds(ids), data: { imported: ids.length } });
      } catch (err) { return toolError(err); }
    });
  }
  server.registerTool("import_pdf_as_underlay", {
    description: "Validate a PDF file (path or base64 content), extract page count, byte length, and MediaBox metadata, and attach a structured PDF underlay to the scene.",
    inputSchema: createInputSchema("PDF"),
  }, async (args) => {
    try {
      const { entity, metadata } = parsePdfUnderlayMetadata(await loadBinaryInput(args), args.path);
      return mcpJson({ success: true, entity_ids: [session.sceneGraph.addEntity(entity as never)], data: { imported: 1, underlay: metadata } });
    } catch (err) { return toolError(err); }
  });

  const exports: Array<[string, (e: Entity[]) => string | Promise<string>]> = [
    ["export_step", (e) => StepParser.exportStepContentAsync(e.filter(is3dEntity), session.geometryEngine)],
    ["export_iges", (e) => StepParser.exportIgesContentAsync(e.filter(is3dEntity), session.geometryEngine)],
    ["export_stl", (e) => StlParser.exportStlLikeContent(e.filter(is3dEntity))],
    ["export_obj", (e) => StlParser.exportObjContent(e.filter(is3dEntity))],
    ["export_gltf", (e) => StlParser.exportGltfContent(e.filter(is3dEntity))],
    ["export_svg", (e) => session.renderer.renderSvg(e, {
      visualStyle: typeof session.parametricEngine.getParameter("visual_style")?.value === "string" ? String(session.parametricEngine.getParameter("visual_style")!.value) : undefined,
      viewStandard: typeof session.parametricEngine.getParameter("view_standard")?.value === "string" ? String(session.parametricEngine.getParameter("view_standard")!.value) : undefined,
      layerColors: getLayerColorMap(session.sceneGraph),
    })],
  ];
  for (const [name, encoder] of exports) {
    const fmt = name.replace("export_", "").toUpperCase();
    server.registerTool(name, {
      description: `Export entities to ${fmt} format. Optional \`path\` writes UTF-8 to disk and returns metadata only by default. Inline calls return UTF-8 by default; use \`encoding\` or \`include_content\` to override.`,
      inputSchema: { ...createExportSchema(fmt), ...createDiskExportOptionsSchema() },
    }, async (args) => {
      try {
        const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
        const text = await encoder(collectEntities(session, args.entity_ids));
        const payload = buildTextExportPayload(text, {
          textField: "content",
          base64Field: "base64",
          path: safePath,
          encoding: args.encoding,
          includeContent: args.include_content,
        });
        if (safePath) {
          await mkdir(path.dirname(safePath), { recursive: true });
          await writeFile(safePath, text, "utf8");
        }
        return mcpJson({
          success: true,
          data: payload,
        });
      } catch (err) { return toolError(err); }
    });
  }
  server.registerTool("export_3mf", {
    description: "Export 3D entities to a standard ZIP/OPC 3MF package (binary Buffer). Returns metadata only by default when `path` is provided (pass `include_content: true` to also return Base64).",
    inputSchema: { ...createExportSchema("3MF"), ...createBinaryExportOptionsSchema("path") },
  }, async (args) => {
    try {
      let safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const buf = await StlParser.export3mfBufferAsync(collectEntities(session, args.entity_ids).filter(is3dEntity));
      if (safePath) safePath = await resolveSafeWritePath(safePath);
      const payload = buildBinaryExportPayload(buf, {
        base64Field: "base64",
        byteLengthField: "byte_length",
        pathField: "path",
        path: safePath,
        includeContent: args.include_content,
      });
      if (safePath) {
        await mkdir(path.dirname(safePath), { recursive: true });
        await writeFile(safePath, buf);
      }
      return mcpJson({
        success: true,
        data: payload,
      });
    } catch (err) { return toolError(err); }
  });

  const withDwgTool = async (bin: DwgToolName, prefix: string, fn: (binary: string, scratch: string) => Promise<ReturnType<typeof mcpJson>>) => {
    const binary = await detectDwgTool(bin);
    if (!binary) return mcpJson({ success: false, error: `${bin} binary not found on PATH. ${getDwgInstallHint()}` });
    const scratch = await mkdtemp(path.join(tmpdir(), prefix));
    try { return await fn(binary, scratch); } catch (err) { return toolError(err); } finally { await rm(scratch, { recursive: true, force: true }).catch(() => undefined); }
  };

  server.registerTool("import_dwg", {
    description: "Import DWG by piping through LibreDWG's `dwg2dxf`. Provide either `path` (DWG on disk) or base64 `content`. Falls back with an error if `dwg2dxf` is not installed (run `dwg_tools_status` to check).",
    inputSchema: createInputSchema("DWG"),
  }, async (args) => {
    let validatedDwgPath: string | undefined;
    let inlineDwgBytes: Buffer | undefined;
    if (args.path !== undefined) {
      try {
        validateConverterPath(args.path, "DWG input path");
        validatedDwgPath = validateConverterPath(await resolveAllowedReadPath(args.path), "DWG input path");
      } catch (err) {
        return toolError(err);
      }
    } else if (args.content !== undefined) {
      try {
        if ((args.encoding ?? "base64") !== "base64") {
          throw new Error("DWG payloads must be supplied as base64 `content`.");
        }
        inlineDwgBytes = decodeInlineBinaryBounded(args.content, { encoding: "base64", label: "DWG inline content" });
      } catch (err) {
        return toolError(err);
      }
    }
    return withDwgTool("dwg2dxf", "dwg-import-", async (bin, scratch) => {
      let dwgPath = validatedDwgPath;
      if (!dwgPath) {
        if (!inlineDwgBytes) throw new Error("Either `path` or base64 `content` is required.");
        dwgPath = path.join(scratch, "input.dwg");
        await writeFile(dwgPath, inlineDwgBytes);
      }
      const dxfPath = path.join(scratch, "out.dxf");
      await runConverter(bin, dwgPath, dxfPath);
      const res = importDxfToSceneData(await readTextFileBounded(dxfPath, { label: "Converted DXF file" }));
      if (!res.success) return mcpJson({ success: false, error: res.error ?? "DXF parse failed after DWG conversion", data: { skippedTypes: res.skippedTypes } });
      for (const n of res.layerNames) { try { const c = res.layerColors?.[n]; session.sceneGraph.createLayer(n, c ? { color: c } : {}); } catch { /* dup */ } }
      const ids = res.newEntities.map((e) => session.sceneGraph.addEntity(e));
      return mcpJson({ success: true, ...capEntityIds(ids), warnings: res.warnings.length ? res.warnings : undefined, data: { imported: res.imported, skippedTypes: res.skippedTypes } });
    });
  });
  server.registerTool("export_dwg", {
    description: "Export the current 2D scene to DWG by writing a DXF and converting via LibreDWG's `dxf2dwg`. Returns metadata only by default when `path` is provided (pass `include_content: true` to also return `dwg_base64`). Run `dwg_tools_status` to confirm `dxf2dwg` is installed.",
    inputSchema: { ...createExportSchema("DWG"), ...createBinaryExportOptionsSchema("path") },
  }, async (args) => {
    let safePath: string | undefined;
    try {
      safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
    } catch (err) {
      return toolError(err);
    }
    return withDwgTool("dxf2dwg", "dwg-export-", async (bin, scratch) => {
      const { dxf, entity_count, skipped_entities } = exportDxfSelection(session.sceneGraph.listEntities(), args.entity_ids, { layers: [...session.sceneGraph.listLayers()], includeHidden: false });
      const dxfPath = path.join(scratch, "in.dxf"), dwgPath = path.join(scratch, "out.dwg");
      await writeFile(dxfPath, dxf, "utf8");
      await runConverter(bin, dxfPath, dwgPath);
      const dwgBytes = await readFileBounded(dwgPath, { label: "Converted DWG file" });
      const payload = buildBinaryExportPayload(dwgBytes, {
        base64Field: "dwg_base64",
        byteLengthField: "byte_length",
        pathField: "path",
        path: safePath,
        includeContent: args.include_content,
      });
      if (safePath) {
        await mkdir(path.dirname(safePath), { recursive: true });
        await writeFile(safePath, dwgBytes);
      }
      const cappedSkipped = capSkippedIds(skipped_entities);
      return mcpJson({
        success: true, warnings: skipped_entities.length ? ["Some entities were not exported; see data.skipped_entities."] : undefined,
        data: {
          ...payload,
          entity_count,
          skipped_entities: cappedSkipped.skipped_ids,
          skipped_count: cappedSkipped.skipped_count,
          ...(cappedSkipped.skipped_ids_truncated
            ? {
                skipped_entities_truncated: true,
                skipped_entities_total: cappedSkipped.skipped_ids_total,
              }
            : {}),
        },
      });
    });
  });
  server.registerTool("dwg_tools_status", {
    description: "Report whether LibreDWG's `dwg2dxf` / `dxf2dwg` binaries are available on PATH so import_dwg / export_dwg can actually convert. Returns the resolved binary paths when present.",
    inputSchema: {},
  }, async () => {
    const tools = await detectDwgTools({ refresh: true }), available = Boolean(tools.dwg2dxf && tools.dxf2dwg);
    return mcpJson({ success: true, data: { available, dwg2dxf: tools.dwg2dxf ?? null, dxf2dwg: tools.dxf2dwg ?? null, install_hint: available ? undefined : getDwgInstallHint() } });
  });
}
