import { access, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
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
import { is3dEntity } from "../utils/entityKinds.js";
import { mcpJson } from "./mcpJson.js";

async function loadInput(args: {
  content?: string;
  path?: string;
  encoding?: "utf8" | "base64";
}): Promise<string> {
  if (args.path) {
    return readFile(args.path, "utf8");
  }
  if (!args.content) {
    throw new Error("Either path or content is required");
  }
  if (args.encoding === "base64") {
    return Buffer.from(args.content, "base64").toString("utf8");
  }
  return args.content;
}

async function loadBinaryInput(args: {
  content?: string;
  path?: string;
  encoding?: "utf8" | "base64";
}): Promise<Buffer> {
  if (args.path) {
    return readFile(args.path);
  }
  if (!args.content) {
    throw new Error("Either path or content is required");
  }
  if (args.encoding === "base64") {
    return Buffer.from(args.content, "base64");
  }
  // If raw content does not start with %PDF- and looks like base64, decode as base64
  if (!args.content.startsWith("%PDF-") && /^[A-Za-z0-9+/=\r\n]+$/.test(args.content.trim())) {
    const decoded = Buffer.from(args.content.trim(), "base64");
    if (decoded.subarray(0, 5).toString("ascii") === "%PDF-") {
      return decoded;
    }
  }
  return Buffer.from(args.content, "latin1");
}

function encodeOutput(
  text: string,
  outPath?: string,
): Promise<{ content: string; base64: string; byte_length: number; path?: string }> {
  const buf = Buffer.from(text, "utf8");
  const base64 = buf.toString("base64");
  const byte_length = buf.byteLength;
  if (!outPath) {
    return Promise.resolve({ content: text, base64, byte_length });
  }
  return writeFile(outPath, buf).then(() => ({ content: text, base64, byte_length, path: outPath }));
}

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function collectEntities(session: CadSession, ids?: string[]): Entity[] {
  const layers = session.sceneGraph.getLayers();
  const set = ids?.length ? new Set(ids) : null;
  return session.sceneGraph.listEntities().filter((entity) => {
    if (set) {
      return set.has(entity.id);
    }
    const layerName = entity.layer ?? "0";
    return layers.get(layerName)?.visible !== false;
  });
}

function getLayerColorMap(session: CadSession): Map<string, string> {
  const map = new Map<string, string>();
  for (const layer of session.sceneGraph.listLayers()) {
    if (typeof layer.color === "string" && layer.color.trim().length > 0) {
      map.set(layer.name, layer.color);
    }
  }
  return map;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseSvgAttrs(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(tagContent)) !== null) {
    attrs[m[1].toLowerCase()] = unescapeXml(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function parseSvgNumber(val: string | undefined, fallback = 0): number {
  if (val === undefined) return fallback;
  const n = Number.parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

function parseSvgPoints(raw: string | undefined): number[] {
  if (!raw) return [];
  const nums = raw.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!nums) return [];
  const out: number[] = [];
  for (const tok of nums) {
    const n = Number(tok);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

type Matrix2D = [number, number, number, number, number, number];

const IDENTITY_MATRIX: Matrix2D = [1, 0, 0, 1, 0, 0];

function mulMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m: Matrix2D, x: number, y: number): [number, number] {
  return [
    m[0] * x + m[2] * y + m[4],
    m[1] * x + m[3] * y + m[5],
  ];
}

function parseSvgTransform(transform: string | undefined): Matrix2D {
  if (!transform || !transform.trim()) return IDENTITY_MATRIX;
  let mat: Matrix2D = IDENTITY_MATRIX;
  const opRe = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = opRe.exec(transform)) !== null) {
    const fn = m[1].toLowerCase();
    const nums = parseSvgPoints(m[2]);
    let op: Matrix2D | null = null;
    switch (fn) {
      case "translate": {
        const tx = nums[0] ?? 0;
        const ty = nums[1] ?? 0;
        op = [1, 0, 0, 1, tx, ty];
        break;
      }
      case "scale": {
        const sx = nums[0] ?? 1;
        const sy = nums.length >= 2 ? nums[1] : sx;
        op = [sx, 0, 0, sy, 0, 0];
        break;
      }
      case "rotate": {
        const degVal = nums[0] ?? 0;
        const rad = (degVal * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const rot: Matrix2D = [cos, sin, -sin, cos, 0, 0];
        if (nums.length >= 3) {
          const cx = nums[1];
          const cy = nums[2];
          op = mulMatrix(mulMatrix([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
        } else {
          op = rot;
        }
        break;
      }
      case "skewx": {
        const degVal = nums[0] ?? 0;
        op = [1, 0, Math.tan((degVal * Math.PI) / 180), 1, 0, 0];
        break;
      }
      case "skewy": {
        const degVal = nums[0] ?? 0;
        op = [1, Math.tan((degVal * Math.PI) / 180), 0, 1, 0, 0];
        break;
      }
      case "matrix": {
        if (nums.length >= 6) {
          op = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
        }
        break;
      }
      default:
        break;
    }
    if (op) {
      mat = mulMatrix(mat, op);
    }
  }
  return mat;
}

function transformEllipseGeometry(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  mat: Matrix2D,
  yToMath: (y: number) => number,
  flipY: boolean,
): { cx: number; cy: number; rx: number; ry: number; rot: number; isCircle: boolean } {
  const [tcx, tcySvg] = applyMatrix(mat, cx, cy);
  const tcy = yToMath(tcySvg);
  const fy = flipY ? -1 : 1;

  // Axis-aligned (pure translation / scaling, no rotation or skew)
  if (Math.abs(mat[1]) < 1e-9 && Math.abs(mat[2]) < 1e-9) {
    const srx = Math.abs(mat[0]) * rx;
    const sry = Math.abs(mat[3]) * ry;
    const isCircle = Math.abs(srx - sry) <= 1e-6 * Math.max(srx, sry, 1);
    return { cx: tcx, cy: tcy, rx: srx, ry: sry, rot: 0, isCircle };
  }

  // General 2D affine image of ellipse: conjugate semi-axes u, v in CAD space
  const ux = mat[0] * rx;
  const uy = fy * mat[1] * rx;
  const vx = mat[2] * ry;
  const vy = fy * mat[3] * ry;

  // Symmetric 2x2 matrix S = A * A^T where columns of A are u and v
  const s11 = ux * ux + vx * vx;
  const s12 = ux * uy + vx * vy;
  const s22 = uy * uy + vy * vy;

  const tr = s11 + s22;
  const diff = s11 - s22;
  const disc = Math.hypot(diff, 2 * s12);
  const r1 = Math.sqrt(Math.max(0, (tr + disc) / 2));
  const r2 = Math.sqrt(Math.max(0, (tr - disc) / 2));
  const rot = Math.abs(s12) < 1e-12 && diff >= 0 ? 0 : 0.5 * Math.atan2(2 * s12, diff);
  const isCircle = Math.abs(r1 - r2) <= 1e-6 * Math.max(r1, r2, 1);
  return { cx: tcx, cy: tcy, rx: r1, ry: r2, rot, isCircle };
}

function parseSvgPathToEntities(
  d: string,
  mat: Matrix2D,
  yToMath: (y: number) => number,
  flipY: boolean,
  props?: Record<string, unknown>,
): NewEntity2D[] {
  const entities: NewEntity2D[] = [];
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens || tokens.length === 0) return entities;

  const toCad = (xSvg: number, ySvg: number): [number, number] => {
    const [tx, ty] = applyMatrix(mat, xSvg, ySvg);
    return [tx, yToMath(ty)];
  };

  const scaleX = Math.hypot(mat[0], mat[1]);
  const scaleY = Math.hypot(mat[2], mat[3]);
  const dot = mat[0] * mat[2] + mat[1] * mat[3];
  const det = mat[0] * mat[3] - mat[1] * mat[2];
  const isUniformSimilarity =
    scaleX > 1e-9 &&
    Math.abs(scaleX - scaleY) <= 1e-5 * Math.max(scaleX, scaleY) &&
    Math.abs(dot) <= 1e-5 * scaleX * scaleY;

  let idx = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  let currentPts: number[] = [];

  const pushSvgPt = (xSvg: number, ySvg: number) => {
    const [px, py] = toCad(xSvg, ySvg);
    currentPts.push(px, py);
  };

  const flushPolyline = (closed: boolean) => {
    if (currentPts.length >= 4) {
      if (currentPts.length === 4 && !closed) {
        entities.push({
          type: "line",
          coords: [...currentPts],
          ...(props ? { properties: { ...props } } : {}),
        });
      } else {
        entities.push({
          type: "polyline",
          coords: [...currentPts],
          closed,
          ...(props ? { properties: { ...props } } : {}),
        } as NewEntity2D);
      }
    }
    currentPts = [];
  };

  const nextNum = (): number => {
    const val = Number(tokens[idx++]);
    return Number.isFinite(val) ? val : 0;
  };
  const isCommand = (token: string): boolean => /^[a-zA-Z]$/.test(token);
  const hasNum = (): boolean => idx < tokens.length && !isCommand(tokens[idx]);

  while (idx < tokens.length) {
    const iterationStart = idx;
    if (isCommand(tokens[idx])) {
      cmd = tokens[idx++];
    } else if (!cmd) {
      throw new Error(`Invalid SVG path data: unexpected numeric token "${tokens[idx]}".`);
    }
    switch (cmd) {
      case "M":
      case "m": {
        flushPolyline(false);
        const rel = cmd === "m";
        const x = (rel ? cx : 0) + nextNum();
        const y = (rel ? cy : 0) + nextNum();
        cx = x;
        cy = y;
        startX = x;
        startY = y;
        pushSvgPt(cx, cy);
        cmd = rel ? "l" : "L";
        while (hasNum()) {
          const lx = (rel ? cx : 0) + nextNum();
          const ly = (rel ? cy : 0) + nextNum();
          cx = lx;
          cy = ly;
          pushSvgPt(cx, cy);
        }
        break;
      }
      case "L":
      case "l": {
        const rel = cmd === "l";
        while (hasNum()) {
          cx = (rel ? cx : 0) + nextNum();
          cy = (rel ? cy : 0) + nextNum();
          pushSvgPt(cx, cy);
        }
        break;
      }
      case "H":
      case "h": {
        const rel = cmd === "h";
        while (hasNum()) {
          cx = (rel ? cx : 0) + nextNum();
          pushSvgPt(cx, cy);
        }
        break;
      }
      case "V":
      case "v": {
        const rel = cmd === "v";
        while (hasNum()) {
          cy = (rel ? cy : 0) + nextNum();
          pushSvgPt(cx, cy);
        }
        break;
      }
      case "C":
      case "c": {
        const rel = cmd === "c";
        while (hasNum()) {
          const x1 = (rel ? cx : 0) + nextNum();
          const y1 = (rel ? cy : 0) + nextNum();
          const x2 = (rel ? cx : 0) + nextNum();
          const y2 = (rel ? cy : 0) + nextNum();
          const x = (rel ? cx : 0) + nextNum();
          const y = (rel ? cy : 0) + nextNum();
          // Sample cubic bezier into 8 segments
          for (let s = 1; s <= 8; s++) {
            const t = s / 8;
            const mt = 1 - t;
            const bx = mt ** 3 * cx + 3 * mt ** 2 * t * x1 + 3 * mt * t ** 2 * x2 + t ** 3 * x;
            const by = mt ** 3 * cy + 3 * mt ** 2 * t * y1 + 3 * mt * t ** 2 * y2 + t ** 3 * y;
            pushSvgPt(bx, by);
          }
          cx = x;
          cy = y;
        }
        break;
      }
      case "Q":
      case "q": {
        const rel = cmd === "q";
        while (hasNum()) {
          const x1 = (rel ? cx : 0) + nextNum();
          const y1 = (rel ? cy : 0) + nextNum();
          const x = (rel ? cx : 0) + nextNum();
          const y = (rel ? cy : 0) + nextNum();
          for (let s = 1; s <= 6; s++) {
            const t = s / 6;
            const mt = 1 - t;
            const bx = mt ** 2 * cx + 2 * mt * t * x1 + t ** 2 * x;
            const by = mt ** 2 * cy + 2 * mt * t * y1 + t ** 2 * y;
            pushSvgPt(bx, by);
          }
          cx = x;
          cy = y;
        }
        break;
      }
      case "A":
      case "a": {
        const rel = cmd === "a";
        while (hasNum()) {
          const rx = Math.abs(nextNum());
          const ry = Math.abs(nextNum());
          const _xRot = nextNum();
          const largeArc = nextNum() !== 0;
          const sweep = nextNum() !== 0;
          const x = (rel ? cx : 0) + nextNum();
          const y = (rel ? cy : 0) + nextNum();

          // Convert circular SVG arc to native arc entity if rx ~= ry, standalone, and transform is uniform similarity
          if (rx > 0 && Math.abs(rx - ry) < 1e-3 && currentPts.length === 2 && isUniformSimilarity) {
            const [mx0, my0] = toCad(cx, cy);
            const [mx1, my1] = toCad(x, y);
            const dx = mx1 - mx0;
            const dy = my1 - my0;
            const chord = Math.hypot(dx, dy);
            const rScaled = rx * scaleX;
            if (chord > 1e-6 && chord <= 2 * rScaled + 1e-4) {
              const r = Math.max(rScaled, chord / 2);
              const midX = (mx0 + mx1) / 2;
              const midY = (my0 + my1) / 2;
              const h = Math.sqrt(Math.max(0, r * r - (chord / 2) ** 2));
              const nx = -dy / chord;
              const ny = dx / chord;
              // Account for SVG Y-flip and potential reflection in mat (det < 0)
              const baseCcw = flipY ? !sweep : sweep;
              const ccw = det >= 0 ? baseCcw : !baseCcw;
              const sign = ccw !== largeArc ? 1 : -1;
              const centerX = midX + sign * h * nx;
              const centerY = midY + sign * h * ny;
              const a0 = Math.atan2(my0 - centerY, mx0 - centerX);
              const a1 = Math.atan2(my1 - centerY, mx1 - centerX);
              entities.push({
                type: "arc",
                coords: ccw ? [centerX, centerY, r, a0, a1] : [centerX, centerY, r, a1, a0],
                ...(props ? { properties: { ...props } } : {}),
              });
              cx = x;
              cy = y;
              const [endX, endY] = toCad(cx, cy);
              currentPts = [endX, endY];
              continue;
            }
          }
          cx = x;
          cy = y;
          pushSvgPt(cx, cy);
        }
        break;
      }
      case "Z":
      case "z":
        cx = startX;
        cy = startY;
        flushPolyline(true);
        cmd = "";
        break;
      default:
        // Skip unsupported command numbers
        while (hasNum()) idx++;
        break;
    }
    if (idx <= iterationStart) {
      throw new Error(`Invalid SVG path data: command "${cmd}" did not consume input.`);
    }
  }
  flushPolyline(false);
  return entities;
}

const SVG_SKIP_CONTAINERS = new Set([
  "defs",
  "clippath",
  "mask",
  "style",
  "title",
  "desc",
  "metadata",
  "script",
  "marker",
  "pattern",
  "lineargradient",
  "radialgradient",
  "filter",
]);

function findTagEnd(src: string, startIdx: number): number {
  let quote: string | null = null;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

export function parseSvgContent(svgText: string): NewEntity2D[] {
  if (typeof svgText !== "string" || !svgText.trim()) {
    throw new Error("SVG content is empty.");
  }
  if (!/<svg\b/i.test(svgText)) {
    throw new Error("Invalid SVG content: missing <svg> root element.");
  }

  const cleaned = svgText.replace(/<!--[\s\S]*?-->/g, "");

  let vbMinY = 0;
  let vbHeight: number | undefined;
  const svgOpenMatch = cleaned.match(/<svg\b([^>]*)>/i);
  if (svgOpenMatch) {
    const svgAttrs = parseSvgAttrs(svgOpenMatch[1]);
    if (svgAttrs.viewbox) {
      const nums = parseSvgPoints(svgAttrs.viewbox);
      if (nums.length >= 4 && nums[3] > 0) {
        vbMinY = nums[1];
        vbHeight = nums[3];
      }
    } else if (svgAttrs.height) {
      const h = parseSvgNumber(svgAttrs.height, 0);
      if (h > 0) vbHeight = h;
    }
  }

  const flipY = vbHeight !== undefined;
  const yToMath = (ySvg: number): number =>
    vbHeight !== undefined ? vbMinY + vbHeight - ySvg : ySvg;

  const entities: NewEntity2D[] = [];

  type InheritedStyle = { stroke?: string; strokeWidth?: string };
  const ctmStack: Matrix2D[] = [IDENTITY_MATRIX];
  const styleStack: InheritedStyle[] = [{}];
  let skipDepth = 0;

  const currentCtm = (): Matrix2D => ctmStack[ctmStack.length - 1];
  const currentStyle = (): InheritedStyle => styleStack[styleStack.length - 1];

  const styleFromAttrs = (attrs: Record<string, string>): Record<string, unknown> => {
    const inherited = currentStyle();
    const props: Record<string, unknown> = { source: "svg-import" };
    const stroke = attrs.stroke ?? inherited.stroke;
    if (stroke && stroke !== "none") props.color = stroke;
    const strokeWidth = attrs["stroke-width"] ?? inherited.strokeWidth;
    if (strokeWidth) {
      const sw = parseSvgNumber(strokeWidth, 0);
      if (sw > 0) props.lineweight = sw;
    }
    return props;
  };

  let pos = 0;
  while (pos < cleaned.length) {
    const lt = cleaned.indexOf("<", pos);
    if (lt === -1) break;

    // Skip CDATA
    if (cleaned.startsWith("<![CDATA[", lt)) {
      const cdEnd = cleaned.indexOf("]]>", lt + 9);
      pos = cdEnd === -1 ? cleaned.length : cdEnd + 3;
      continue;
    }
    // Skip XML declarations / DOCTYPE
    if (cleaned.startsWith("<?", lt) || cleaned.startsWith("<!", lt)) {
      const gt = cleaned.indexOf(">", lt + 2);
      pos = gt === -1 ? cleaned.length : gt + 1;
      continue;
    }

    const gt = findTagEnd(cleaned, lt + 1);
    if (gt === -1) break;

    const rawTag = cleaned.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawTag) continue;

    // Closing tag
    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().split(/\s+/)[0].toLowerCase();
      if (skipDepth > 0) {
        if (SVG_SKIP_CONTAINERS.has(closeName)) {
          skipDepth--;
        }
      } else if (closeName === "g" || closeName === "svg" || closeName === "a") {
        if (ctmStack.length > 1) ctmStack.pop();
        if (styleStack.length > 1) styleStack.pop();
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const tagBody = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag;
    const nameMatch = tagBody.match(/^([a-zA-Z_:][\w:.-]*)/);
    if (!nameMatch) continue;
    const tagName = nameMatch[1].toLowerCase();
    const attrStr = tagBody.slice(nameMatch[0].length);

    if (SVG_SKIP_CONTAINERS.has(tagName)) {
      if (!selfClosing) skipDepth++;
      continue;
    }
    if (skipDepth > 0) continue;

    const a = parseSvgAttrs(attrStr);

    if (tagName === "g" || tagName === "svg" || tagName === "a") {
      if (!selfClosing) {
        const nextCtm = mulMatrix(currentCtm(), parseSvgTransform(a.transform));
        ctmStack.push(nextCtm);
        const parentStyle = currentStyle();
        styleStack.push({
          stroke: a.stroke ?? parentStyle.stroke,
          strokeWidth: a["stroke-width"] ?? parentStyle.strokeWidth,
        });
      }
      continue;
    }

    const mat = mulMatrix(currentCtm(), parseSvgTransform(a.transform));
    const toCad = (xSvg: number, ySvg: number): [number, number] => {
      const [tx, ty] = applyMatrix(mat, xSvg, ySvg);
      return [tx, yToMath(ty)];
    };

    switch (tagName) {
      case "line": {
        const [x1, y1] = toCad(parseSvgNumber(a.x1), parseSvgNumber(a.y1));
        const [x2, y2] = toCad(parseSvgNumber(a.x2), parseSvgNumber(a.y2));
        entities.push({ type: "line", coords: [x1, y1, x2, y2], properties: styleFromAttrs(a) });
        break;
      }
      case "rect": {
        const x = parseSvgNumber(a.x);
        const ySvg = parseSvgNumber(a.y);
        const w = parseSvgNumber(a.width);
        const h = parseSvgNumber(a.height);
        if (w > 0 && h > 0) {
          const isAxisAligned = Math.abs(mat[1]) < 1e-9 && Math.abs(mat[2]) < 1e-9;
          const props = styleFromAttrs(a);
          if (isAxisAligned) {
            const [px0, py0] = toCad(x, ySvg);
            const [px1, py1] = toCad(x + w, ySvg + h);
            const minX = Math.min(px0, px1);
            const maxX = Math.max(px0, px1);
            const minY = Math.min(py0, py1);
            const maxY = Math.max(py0, py1);
            const rw = maxX - minX;
            const rh = maxY - minY;
            if (rw > 0 && rh > 0) {
              const rx = parseSvgNumber(a.rx ?? a.ry, 0);
              if (rx > 0) {
                const scaleFactor = Math.min(Math.abs(mat[0]), Math.abs(mat[3]));
                if (scaleFactor > 0) props.cornerRadius = rx * scaleFactor;
              }
              entities.push({ type: "rectangle", coords: [minX, minY, rw, rh], properties: props });
            }
          } else {
            const [c0x, c0y] = toCad(x, ySvg);
            const [c1x, c1y] = toCad(x + w, ySvg);
            const [c2x, c2y] = toCad(x + w, ySvg + h);
            const [c3x, c3y] = toCad(x, ySvg + h);
            entities.push({
              type: "polygon",
              coords: [c0x, c0y, c1x, c1y, c2x, c2y, c3x, c3y],
              properties: { ...props, closed: true },
            });
          }
        }
        break;
      }
      case "circle": {
        const cx = parseSvgNumber(a.cx);
        const cy = parseSvgNumber(a.cy);
        const r = parseSvgNumber(a.r);
        if (r > 0) {
          const geom = transformEllipseGeometry(cx, cy, r, r, mat, yToMath, flipY);
          if (geom.rx > 0 && geom.ry > 0) {
            if (geom.isCircle) {
              entities.push({
                type: "circle",
                coords: [geom.cx, geom.cy, (geom.rx + geom.ry) / 2],
                properties: styleFromAttrs(a),
              });
            } else {
              entities.push({
                type: "ellipse",
                coords: [geom.cx, geom.cy, geom.rx, geom.ry, geom.rot],
                properties: styleFromAttrs(a),
              });
            }
          }
        }
        break;
      }
      case "ellipse": {
        const cx = parseSvgNumber(a.cx);
        const cy = parseSvgNumber(a.cy);
        const rx = parseSvgNumber(a.rx);
        const ry = parseSvgNumber(a.ry);
        if (rx > 0 && ry > 0) {
          const geom = transformEllipseGeometry(cx, cy, rx, ry, mat, yToMath, flipY);
          if (geom.rx > 0 && geom.ry > 0) {
            entities.push({
              type: "ellipse",
              coords: [geom.cx, geom.cy, geom.rx, geom.ry, geom.rot],
              properties: styleFromAttrs(a),
            });
          }
        }
        break;
      }
      case "polygon": {
        const rawPts = parseSvgPoints(a.points);
        if (rawPts.length >= 6) {
          const coords: number[] = [];
          for (let i = 0; i + 1 < rawPts.length; i += 2) {
            const [px, py] = toCad(rawPts[i], rawPts[i + 1]);
            coords.push(px, py);
          }
          entities.push({
            type: "polygon",
            coords,
            properties: { ...styleFromAttrs(a), closed: true },
          });
        }
        break;
      }
      case "polyline": {
        const rawPts = parseSvgPoints(a.points);
        if (rawPts.length >= 4) {
          const coords: number[] = [];
          for (let i = 0; i + 1 < rawPts.length; i += 2) {
            const [px, py] = toCad(rawPts[i], rawPts[i + 1]);
            coords.push(px, py);
          }
          entities.push({
            type: "polyline",
            coords,
            closed: false,
            properties: styleFromAttrs(a),
          } as NewEntity2D);
        }
        break;
      }
      case "path": {
        if (a.d) {
          entities.push(...parseSvgPathToEntities(a.d, mat, yToMath, flipY, styleFromAttrs(a)));
        }
        break;
      }
      case "text": {
        if (!selfClosing) {
          const closeRe = /<\/text\s*>/gi;
          closeRe.lastIndex = pos;
          const closeMatch = closeRe.exec(cleaned);
          const inner = closeMatch ? cleaned.slice(pos, closeMatch.index) : "";
          pos = closeMatch ? closeMatch.index + closeMatch[0].length : cleaned.length;
          const tspanMatches = [...inner.matchAll(/<tspan\b[^>]*>([\s\S]*?)<\/tspan>/gi)];
          const content =
            tspanMatches.length > 0
              ? tspanMatches.map((tm) => unescapeXml(tm[1].replace(/<[^>]+>/g, ""))).join("\n")
              : unescapeXml(inner.replace(/<[^>]+>/g, "")).trim();
          if (!content) break;
          const [x, y] = toCad(parseSvgNumber(a.x), parseSvgNumber(a.y));
          const scaleY = Math.hypot(mat[2], mat[3]) || 1;
          const height = (parseSvgNumber(a["font-size"], 4) || 4) * scaleY;
          const rotDeg = (Math.atan2((flipY ? -1 : 1) * mat[1], mat[0]) * 180) / Math.PI;
          if (content.includes("\n")) {
            entities.push({
              type: "mtext",
              coords: [x, y],
              properties: { ...styleFromAttrs(a), content, height, width: Math.max(20, height * 15), rotation: rotDeg },
            });
          } else {
            entities.push({
              type: "text",
              coords: [x, y],
              properties: { ...styleFromAttrs(a), content, height, rotation: rotDeg },
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return entities;
}

export function parsePdfUnderlayMetadata(
  pdfBuffer: Buffer,
  sourcePath?: string,
): {
  entity: NewEntity2D;
  metadata: {
    filename: string;
    pdfVersion: string;
    byteLength: number;
    pageCount: number;
    mediaBox: [number, number, number, number] | null;
    widthMm: number;
    heightMm: number;
  };
} {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.byteLength < 8) {
    throw new Error("Invalid PDF input: buffer is too small.");
  }
  const headText = pdfBuffer.subarray(0, Math.min(1024, pdfBuffer.byteLength)).toString("latin1");
  const headerMatch = headText.match(/%PDF-(\d+\.\d+)/);
  if (!headerMatch) {
    throw new Error("Invalid PDF file: missing %PDF- header.");
  }
  const pdfVersion = headerMatch[1];
  const fullLatin1 = pdfBuffer.toString("latin1");

  // Determine page count from /Type /Page (not /Pages) or /Pages /Count N
  const pageMatches = fullLatin1.match(/\/Type\s*\/Page\b(?!s)/g);
  let pageCount = pageMatches ? pageMatches.length : 0;
  if (pageCount === 0) {
    const countMatch = fullLatin1.match(/\/Type\s*\/Pages\b[\s\S]{0,200}?\/Count\s+(\d+)/);
    if (countMatch) {
      pageCount = Number.parseInt(countMatch[1], 10) || 1;
    } else {
      pageCount = 1;
    }
  }

  let mediaBox: [number, number, number, number] | null = null;
  const mbMatch = fullLatin1.match(
    /\/MediaBox\s*\[\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*\]/,
  );
  if (mbMatch) {
    const nums = [1, 2, 3, 4].map((i) => Number.parseFloat(mbMatch[i]));
    if (nums.every(Number.isFinite)) {
      mediaBox = [nums[0], nums[1], nums[2], nums[3]];
    }
  }

  const PT_TO_MM = 25.4 / 72;
  const widthMm = mediaBox ? Number(((mediaBox[2] - mediaBox[0]) * PT_TO_MM).toFixed(2)) : 210;
  const heightMm = mediaBox ? Number(((mediaBox[3] - mediaBox[1]) * PT_TO_MM).toFixed(2)) : 297;
  const filename = sourcePath ? path.basename(sourcePath) : "underlay.pdf";
  const byteLength = pdfBuffer.byteLength;

  const entity: NewEntity2D = {
    type: "mtext",
    coords: [0, 0],
    properties: {
      source: "pdf-underlay",
      filename,
      path: sourcePath,
      pdfVersion,
      pageCount,
      byteLength,
      mediaBox,
      width: widthMm,
      height: heightMm,
      content: `PDF Underlay: ${filename} (${pageCount} page${pageCount === 1 ? "" : "s"}, ${byteLength} bytes)`,
    },
  };

  return {
    entity,
    metadata: {
      filename,
      pdfVersion,
      byteLength,
      pageCount,
      mediaBox,
      widthMm,
      heightMm,
    },
  };
}

export const IO_TOOL_NAMES = [
  "import_step",
  "import_iges",
  "import_stl",
  "import_obj",
  "import_svg",
  "import_pdf_as_underlay",
  "export_step",
  "export_iges",
  "export_stl",
  "export_obj",
  "export_svg",
  "export_gltf",
  "export_3mf",
  "import_dwg",
  "export_dwg",
  "dwg_tools_status",
] as const;

type DwgToolBinaries = {
  dwg2dxf?: string;
  dxf2dwg?: string;
};

async function findExecutableInPath(name: string): Promise<string | undefined> {
  const isWin = process.platform === "win32";
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = isWin
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim())
        .filter(Boolean)
    : [""];

  const hasExt = path.extname(name).length > 0;
  const candidates = hasExt ? [name] : isWin ? [...exts.map((e) => `${name}${e}`), name] : [name];

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const fullPath = path.join(dir, candidate);
      try {
        await access(fullPath, isWin ? fsConstants.F_OK : fsConstants.X_OK);
        return fullPath;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

export async function detectDwgTools(): Promise<DwgToolBinaries> {
  const out: DwgToolBinaries = {};
  const isWin = process.platform === "win32";
  const locator = isWin ? "where" : "which";

  for (const name of ["dwg2dxf", "dxf2dwg"] as const) {
    let found = await new Promise<string | undefined>((resolve) => {
      const proc = spawn(locator, [name], { windowsHide: true });
      let buf = "";
      proc.stdout.on("data", (chunk) => (buf += chunk.toString()));
      proc.on("close", (code) => {
        const line = buf
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        resolve(code === 0 && line ? line : undefined);
      });
      proc.on("error", () => resolve(undefined));
    });
    if (!found) {
      found = await findExecutableInPath(name);
    }
    if (found) out[name] = found;
  }
  return out;
}

function getDwgInstallHint(): string {
  if (process.platform === "win32") {
    return "Install LibreDWG on Windows (e.g. via MSYS2 `pacman -S mingw-w64-x86_64-libredwg` or download/build from https://github.com/LibreDWG/libredwg) and ensure `dwg2dxf.exe` and `dxf2dwg.exe` are on your system PATH.";
  }
  return "Install LibreDWG (e.g. `apt install libredwg-tools` on Linux, `brew install libredwg` on macOS, or build from https://github.com/LibreDWG/libredwg) and ensure `dwg2dxf` and `dxf2dwg` are on PATH.";
}

async function runConverter(
  binary: string,
  inputPath: string,
  outputPath: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, ["-o", outputPath, inputPath], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `${path.basename(binary)} exited with code ${code}: ${stderr.trim() || stdout.trim()}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function registerIoTools(server: McpServer, session: CadSession): void {
  const inputSchema = {
    content: z.string().optional(),
    path: z.string().optional(),
    encoding: z.enum(["utf8", "base64"]).optional(),
  };

  type ImportedEntityLike = {
    id?: string;
    type: string;
    coords: number[];
    layer?: string;
    properties?: Record<string, unknown>;
  };

  const registerImport = (
    name: string,
    parser: (text: string) => ImportedEntityLike[] | Promise<ImportedEntityLike[]>,
  ) => {
    server.registerTool(
      name,
      { description: `Import ${name.replace("import_", "").toUpperCase()} content.`, inputSchema },
      async (args) => {
        try {
          const text = await loadInput(args);
          const entities = await parser(text);
          const ids = entities.map((entity) => session.sceneGraph.addEntity(entity as never));
          return mcpJson({ success: true, entity_ids: ids, data: { imported: ids.length } });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerImport("import_step", (text) =>
    StepParser.parseStepContentAsync(text, session.geometryEngine),
  );
  registerImport("import_iges", (text) =>
    StepParser.parseIgesContentAsync(text, session.geometryEngine),
  );
  server.registerTool(
    "import_stl",
    { description: "Import ASCII or binary STL content into 3D entities.", inputSchema },
    async (args) => {
      try {
        let payload: string | Buffer;
        if (args.path) {
          payload = await readFile(args.path);
        } else if (!args.content) {
          throw new Error("Either path or content is required");
        } else if (args.encoding === "base64") {
          payload = Buffer.from(args.content, "base64");
        } else {
          payload = args.content;
        }
        const entities = StlParser.parseStlLikeContent(payload);
        const ids = entities.map((entity) => session.sceneGraph.addEntity(entity as never));
        return mcpJson({ success: true, entity_ids: ids, data: { imported: ids.length } });
      } catch (err) {
        return toolError(err);
      }
    },
  );
  registerImport("import_obj", (text) => StlParser.parseObjContent(text));
  registerImport("import_svg", (text) => parseSvgContent(text));

  server.registerTool(
    "import_pdf_as_underlay",
    {
      description:
        "Validate a PDF file (path or base64 content), extract page count, byte length, and MediaBox metadata, and attach a structured PDF underlay to the scene.",
      inputSchema,
    },
    async (args) => {
      try {
        const buf = await loadBinaryInput(args);
        const { entity, metadata } = parsePdfUnderlayMetadata(buf, args.path);
        const id = session.sceneGraph.addEntity(entity as never);
        return mcpJson({
          success: true,
          entity_ids: [id],
          data: {
            imported: 1,
            underlay: metadata,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const registerExport = (name: string, encoder: (entities: Entity[]) => string | Promise<string>) => {
    server.registerTool(
      name,
      {
        description: `Export entities to ${name.replace("export_", "").toUpperCase()} format.`,
        inputSchema: {
          entity_ids: z.array(z.string()).optional(),
          path: z.string().optional(),
        },
      },
      async (args) => {
        try {
          const entities = collectEntities(session, args.entity_ids);
          const text = await encoder(entities);
          const out = await encodeOutput(text, args.path);
          return mcpJson({ success: true, data: out });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerExport("export_step", (entities) =>
    StepParser.exportStepContentAsync(entities.filter(is3dEntity), session.geometryEngine),
  );
  registerExport("export_iges", (entities) =>
    StepParser.exportIgesContentAsync(entities.filter(is3dEntity), session.geometryEngine),
  );
  registerExport("export_stl", (entities) => StlParser.exportStlLikeContent(entities.filter(is3dEntity)));
  registerExport("export_obj", (entities) => StlParser.exportObjContent(entities.filter(is3dEntity)));
  registerExport("export_svg", (entities) => {
    const visualStyleParam = session.parametricEngine.getParameter("visual_style");
    const viewStandardParam = session.parametricEngine.getParameter("view_standard");
    return session.renderer.renderSvg(entities, {
      visualStyle: typeof visualStyleParam?.value === "string" ? visualStyleParam.value : undefined,
      viewStandard: typeof viewStandardParam?.value === "string" ? viewStandardParam.value : undefined,
      layerColors: getLayerColorMap(session),
    });
  });
  registerExport("export_gltf", (entities) => StlParser.exportGltfContent(entities.filter(is3dEntity)));

  server.registerTool(
    "export_3mf",
    {
      description: "Export 3D entities to a standard ZIP/OPC 3MF package (binary Buffer).",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        path: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const entities = collectEntities(session, args.entity_ids).filter(is3dEntity);
        const buf = StlParser.export3mfBuffer(entities);
        if (args.path) {
          await writeFile(args.path, buf);
        }
        return mcpJson({
          success: true,
          data: {
            base64: buf.toString("base64"),
            byte_length: buf.byteLength,
            path: args.path,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "import_dwg",
    {
      description:
        "Import DWG by piping through LibreDWG's `dwg2dxf`. Provide either `path` (DWG on disk) or base64 `content`. Falls back with an error if `dwg2dxf` is not installed (run `dwg_tools_status` to check).",
      inputSchema: {
        path: z.string().optional(),
        content: z.string().optional(),
        encoding: z.enum(["utf8", "base64"]).optional(),
      },
    },
    async (args) => {
      const tools = await detectDwgTools();
      if (!tools.dwg2dxf) {
        return mcpJson({
          success: false,
          error: `dwg2dxf binary not found on PATH. ${getDwgInstallHint()}`,
        });
      }

      let dwgPath = args.path;
      let scratch: string | undefined;
      try {
        if (!dwgPath) {
          if (!args.content) {
            throw new Error("Either `path` or base64 `content` is required.");
          }
          if ((args.encoding ?? "base64") !== "base64") {
            throw new Error("DWG payloads must be supplied as base64 `content`.");
          }
          scratch = await mkdtemp(path.join(tmpdir(), "dwg-import-"));
          dwgPath = path.join(scratch, "input.dwg");
          await writeFile(dwgPath, Buffer.from(args.content, "base64"));
        }

        const dxfDir = scratch ?? (await mkdtemp(path.join(tmpdir(), "dwg-import-")));
        if (!scratch) scratch = dxfDir;
        const dxfPath = path.join(dxfDir, "out.dxf");
        await runConverter(tools.dwg2dxf, dwgPath, dxfPath);
        const dxfText = await readFile(dxfPath, "utf8");

        const result = importDxfToSceneData(dxfText);
        if (!result.success) {
          return mcpJson({
            success: false,
            error: result.error ?? "DXF parse failed after DWG conversion",
            data: { skippedTypes: result.skippedTypes },
          });
        }
        for (const name of result.layerNames) {
          try {
            const color = result.layerColors?.[name];
            session.sceneGraph.createLayer(name, color ? { color } : {});
          } catch {
            /* duplicate */
          }
        }
        const ids: string[] = [];
        for (const ent of result.newEntities) {
          ids.push(session.sceneGraph.addEntity(ent));
        }
        return mcpJson({
          success: true,
          entity_ids: ids,
          warnings: result.warnings.length ? result.warnings : undefined,
          data: { imported: result.imported, skippedTypes: result.skippedTypes },
        });
      } catch (err) {
        return toolError(err);
      } finally {
        if (scratch) {
          await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    },
  );

  server.registerTool(
    "export_dwg",
    {
      description:
        "Export the current 2D scene to DWG by writing a DXF and converting via LibreDWG's `dxf2dwg`. Returns base64 DWG bytes; pass `path` to also write to disk. Run `dwg_tools_status` to confirm `dxf2dwg` is installed.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        path: z.string().optional(),
      },
    },
    async (args) => {
      const tools = await detectDwgTools();
      if (!tools.dxf2dwg) {
        return mcpJson({
          success: false,
          error: `dxf2dwg binary not found on PATH. ${getDwgInstallHint()}`,
        });
      }

      let scratch: string | undefined;
      try {
        const layers = [...session.sceneGraph.listLayers()];
        const { dxf, entity_count, skipped_entities } = exportDxfSelection(
          session.sceneGraph.listEntities(),
          args.entity_ids,
          { layers, includeHidden: false },
        );
        scratch = await mkdtemp(path.join(tmpdir(), "dwg-export-"));
        const dxfPath = path.join(scratch, "in.dxf");
        const dwgPath = path.join(scratch, "out.dwg");
        await writeFile(dxfPath, dxf, "utf8");
        await runConverter(tools.dxf2dwg, dxfPath, dwgPath);
        const dwgBytes = await readFile(dwgPath);
        if (args.path) {
          await writeFile(args.path, dwgBytes);
        }
        return mcpJson({
          success: true,
          warnings: skipped_entities.length ? ["Some entities were not exported; see data.skipped_entities."] : undefined,
          data: {
            dwg_base64: dwgBytes.toString("base64"),
            byte_length: dwgBytes.byteLength,
            entity_count,
            skipped_entities,
            path: args.path,
          },
        });
      } catch (err) {
        return toolError(err);
      } finally {
        if (scratch) {
          await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    },
  );

  server.registerTool(
    "dwg_tools_status",
    {
      description:
        "Report whether LibreDWG's `dwg2dxf` / `dxf2dwg` binaries are available on PATH so import_dwg / export_dwg can actually convert. Returns the resolved binary paths when present.",
      inputSchema: {},
    },
    async () => {
      const tools = await detectDwgTools();
      const available = Boolean(tools.dwg2dxf && tools.dxf2dwg);
      return mcpJson({
        success: true,
        data: {
          available,
          dwg2dxf: tools.dwg2dxf ?? null,
          dxf2dwg: tools.dxf2dwg ?? null,
          install_hint: available ? undefined : getDwgInstallHint(),
        },
      });
    },
  );
}
