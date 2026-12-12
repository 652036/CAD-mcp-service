import type { Entity, Entity2D } from "./types.js";
import { entitiesToSvg, type SvgRenderOptions } from "../tools/preview/svgPreview.js";
import { is3dEntity } from "../utils/entityKinds.js";

export type ProjectionView = "top" | "bottom" | "front" | "back" | "right" | "left" | "isometric";
export interface RendererOptions extends SvgRenderOptions {
  view?: string;
  viewStandard?: string;
}

const COS30 = Math.cos(Math.PI / 6);
const SIN30 = 0.5;
const BOX_EDGES: ReadonlyArray<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7],
];

export function normalizeProjectionView(view?: string, viewStandard?: string): ProjectionView {
  const v = (view ?? "top").trim().toLowerCase();
  const first = (viewStandard ?? "").toLowerCase().includes("first");
  if (v === "front" || v === "elevation" || v === "xz") return "front";
  if (v === "back" || v === "rear") return "back";
  if (v === "right" || v === "yz" || v === "side") return first ? "left" : "right";
  if (v === "left") return first ? "right" : "left";
  if (v === "bottom") return "bottom";
  if (v === "isometric" || v === "iso" || v === "3d" || v === "perspective") return "isometric";
  return "top";
}

function projectPoint3d(x: number, y: number, z: number, view: ProjectionView): [number, number] {
  switch (view) {
    case "top": return [x, y];
    case "bottom": return [x, -y];
    case "front": return [x, z];
    case "back": return [-x, z];
    case "right": return [y, z];
    case "left": return [-y, z];
    case "isometric": return [(x - y) * COS30, (x + y) * SIN30 + z];
  }
}

function mk2d(
  entity: Entity, view: ProjectionView, type: Entity2D["type"],
  coords: number[], suffix = "", extra?: Record<string, unknown>,
): Entity2D {
  return {
    id: suffix ? `${entity.id}:${suffix}` : entity.id,
    type, coords, layer: entity.layer,
    properties: { ...(entity.properties ?? {}), projectedFrom: entity.type, projectedView: view, ...extra },
  } as Entity2D;
}

function extractBBox3d(entity: Entity) {
  const b = entity.properties?.bbox as { min?: number[]; max?: number[] } | undefined;
  if (!b || !Array.isArray(b.min) || !Array.isArray(b.max) || b.min.length < 3 || b.max.length < 3) return null;
  if (!b.min.every(Number.isFinite) || !b.max.every(Number.isFinite)) return null;
  const w = Math.max(0, b.max[0] - b.min[0]), h = Math.max(0, b.max[1] - b.min[1]), d = Math.max(0, b.max[2] - b.min[2]);
  return w > 0 || h > 0 || d > 0 ? { x: b.min[0], y: b.min[1], z: b.min[2], w, h, d } : null;
}

function projectBoxTo2d(
  entity: Entity, x: number, y: number, z: number, w: number, h: number, d: number, view: ProjectionView,
): Entity2D[] {
  const ortho: Partial<Record<ProjectionView, number[]>> = {
    top: [x, y, w, h], bottom: [x, -(y + h), w, h],
    front: [x, z, w, d], back: [-(x + w), z, w, d],
    right: [y, z, h, d], left: [-(y + h), z, h, d],
  };
  if (ortho[view]) return [mk2d(entity, view, "rectangle", ortho[view]!)];

  const pts = [
    [x, y, z], [x + w, y, z], [x + w, y + h, z], [x, y + h, z],
    [x, y, z + d], [x + w, y, z + d], [x + w, y + h, z + d], [x, y + h, z + d],
  ].map(([px, py, pz]) => projectPoint3d(px, py, pz, "isometric"));
  return BOX_EDGES.map(([a, b], i) => mk2d(entity, view, "line", [pts[a][0], pts[a][1], pts[b][0], pts[b][1]], `edge:${i}`));
}

function projectCylinderLikeTo2d(
  entity: Entity, cx: number, cy: number, cz: number, rBottom: number, rTop: number, height: number, view: ProjectionView,
): Entity2D[] {
  const rb = Math.abs(rBottom), rt = Math.abs(rTop), rMax = Math.max(rb, rt, 0.1), rMin = Math.min(rb, rt);
  if (view === "top" || view === "bottom") {
    const py = view === "top" ? cy : -cy;
    const out = [mk2d(entity, view, "circle", [cx, py, rMax])];
    if (rMin > 1e-6 && Math.abs(rMax - rMin) > 1e-6) out.push(mk2d(entity, view, "circle", [cx, py, rMin], "inner"));
    return out;
  }
  if (view !== "isometric") {
    const [u0, v0] = projectPoint3d(cx, cy, cz, view);
    if (Math.abs(rb - rt) < 1e-6) return [mk2d(entity, view, "rectangle", [u0 - rb, v0, rb * 2, height])];
    const poly = rt > 1e-6
      ? [u0 - rb, v0, u0 + rb, v0, u0 + rt, v0 + height, u0 - rt, v0 + height]
      : [u0 - rb, v0, u0 + rb, v0, u0, v0 + height];
    return [mk2d(entity, view, "polygon", poly, "", { closed: true })];
  }
  const [bu, bv] = projectPoint3d(cx, cy, cz, "isometric");
  const [tu, tv] = projectPoint3d(cx, cy, cz + height, "isometric");
  const rxB = rb * COS30, ryB = rb * SIN30, rxT = rt * COS30, ryT = rt * SIN30;
  const out: Entity2D[] = [];
  if (rxB > 1e-6) out.push(mk2d(entity, view, "ellipse", [bu, bv, rxB, ryB, 0], "bottom"));
  if (rxT > 1e-6) out.push(mk2d(entity, view, "ellipse", [tu, tv, rxT, ryT, 0], "top"));
  out.push(
    mk2d(entity, view, "line", [bu - rxB, bv, tu - rxT, tv], "left"),
    mk2d(entity, view, "line", [bu + rxB, bv, tu + rxT, tv], "right"),
  );
  return out;
}

export function projectEntityTo2d(entity: Entity, viewInput?: string, viewStandard?: string): Entity2D[] {
  if (!is3dEntity(entity)) return [entity];
  const view = normalizeProjectionView(viewInput, viewStandard);
  const c = entity.coords;
  const [x = 0, y = 0, z = 0] = c;

  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const b = extractBBox3d(entity);
      return b
        ? projectBoxTo2d(entity, b.x, b.y, b.z, b.w, b.h, b.d, view)
        : projectBoxTo2d(entity, x, y, z, Math.abs(c[3] ?? 10), Math.abs(c[4] ?? 10), Math.abs(c[5] ?? 10), view);
    }
    case "sphere": {
      const r = Math.max(Math.abs(c[3] ?? 1), 0.1), [u, v] = projectPoint3d(x, y, z, view);
      const out = [mk2d(entity, view, "circle", [u, v, r])];
      if (view === "isometric") out.push(mk2d(entity, view, "ellipse", [u, v, r, r * SIN30, 0], "equator"));
      return out;
    }
    case "cylinder": {
      const r = Math.max(Math.abs(c[3] ?? 1), 0.1);
      return projectCylinderLikeTo2d(entity, x, y, z, r, r, Math.max(Math.abs(c[4] ?? 1), 0.1), view);
    }
    case "cone":
      return projectCylinderLikeTo2d(entity, x, y, z, Math.abs(c[3] ?? 1), Math.abs(c[4] ?? 0), Math.max(Math.abs(c[5] ?? 1), 0.1), view);
    case "torus": {
      const majorR = Math.max(Math.abs(c[3] ?? 5), 0.1), minorR = Math.max(Math.abs(c[4] ?? 1), 0.1);
      const outerR = majorR + minorR, innerR = Math.max(0.05, majorR - minorR);
      if (view === "top" || view === "bottom") {
        const py = view === "top" ? y : -y;
        return [mk2d(entity, view, "circle", [x, py, outerR], "outer"), mk2d(entity, view, "circle", [x, py, innerR], "inner")];
      }
      const [u, v] = projectPoint3d(x, y, z, view);
      if (view === "isometric") {
        return [
          mk2d(entity, view, "ellipse", [u, v, outerR * COS30, outerR * SIN30 + minorR * 0.4, 0], "outer"),
          mk2d(entity, view, "ellipse", [u, v, innerR * COS30, innerR * SIN30, 0], "inner"),
        ];
      }
      return [mk2d(entity, view, "rectangle", [u - outerR, v - minorR, outerR * 2, minorR * 2], "", { cornerRadius: minorR })];
    }
    case "prism": {
      const b = extractBBox3d(entity);
      if (b) return projectBoxTo2d(entity, b.x, b.y, b.z, b.w, b.h, b.d, view);
      return c.length >= 6
        ? projectBoxTo2d(entity, x, y, z, Math.abs(c[3]), Math.abs(c[4]), Math.abs(c[5]), view)
        : projectBoxTo2d(entity, x, y, 0, Math.max(Math.abs(c[2] ?? 10), 0.1), Math.max(Math.abs(c[3] ?? 10), 0.1), Math.max(Math.abs(c[4] ?? 10), 0.1), view);
    }
    case "revolution": {
      const b = extractBBox3d(entity);
      if (b) {
        const r = Math.max(b.w / 2, b.h / 2, 0.5);
        return projectCylinderLikeTo2d(entity, b.x + b.w / 2, b.y + b.h / 2, b.z, r, r, Math.max(b.d, 0.5), view);
      }
      const p = entity.properties;
      const propR = typeof p?.outerRadius === "number" && p.outerRadius > 0
        ? p.outerRadius : typeof p?.radius === "number" && p.radius > 0 ? p.radius : 0;
      const propH = typeof p?.height === "number" && p.height > 0 ? p.height : 0;
      const r = Math.max(propR, Math.abs(c[2] ?? 0), 1);
      return projectCylinderLikeTo2d(entity, x, y, 0, r, r, Math.max(propH, Math.abs(c[3] ?? 0), r), view);
    }
  }
  throw new Error(`Unsupported 3D entity type: ${(entity as Entity).type}`);
}

export const MAX_PREVIEW_DIMENSION = 4096;
export const MAX_PREVIEW_PIXELS = 16_777_216;
export const PREVIEW_LIMITS = Object.freeze({
  maxDimension: MAX_PREVIEW_DIMENSION,
  maxPixels: MAX_PREVIEW_PIXELS,
});

export function validatePreviewDimensions(width: number, height: number): void {
  if (typeof width !== "number" || !Number.isSafeInteger(width) || width <= 0) {
    throw new Error(`Invalid preview width: must be a positive safe integer (1..${MAX_PREVIEW_DIMENSION})`);
  }
  if (width > MAX_PREVIEW_DIMENSION) {
    throw new Error(`Invalid preview width: ${width} exceeds maximum dimension ${MAX_PREVIEW_DIMENSION}`);
  }
  if (typeof height !== "number" || !Number.isSafeInteger(height) || height <= 0) {
    throw new Error(`Invalid preview height: must be a positive safe integer (1..${MAX_PREVIEW_DIMENSION})`);
  }
  if (height > MAX_PREVIEW_DIMENSION) {
    throw new Error(`Invalid preview height: ${height} exceeds maximum dimension ${MAX_PREVIEW_DIMENSION}`);
  }
  if (width > Math.floor(MAX_PREVIEW_PIXELS / height)) {
    throw new Error(`Invalid preview dimensions: ${width}x${height} exceeds maximum pixel count ${MAX_PREVIEW_PIXELS}`);
  }
}

const toSvgPreview = (svg: string) => ({
  mimeType: "image/svg+xml", imageBase64: Buffer.from(svg, "utf8").toString("base64"), svg,
});

export interface RenderImagePreviewOptions extends RendererOptions {
  includeSvg?: boolean;
  maxPngBytes?: number;
}

export const MAX_PREVIEW_SVG_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_PREVIEW_PNG_BYTES = 8 * 1024 * 1024; // 8 MiB

export function assertPreviewSvgSize(svg: string): void {
  const byteLength = Buffer.byteLength(svg, "utf8");
  if (byteLength > MAX_PREVIEW_SVG_BYTES) {
    throw new Error(
      `SVG preview size (${byteLength} bytes) exceeds MAX_PREVIEW_SVG_BYTES (${MAX_PREVIEW_SVG_BYTES} bytes, 4 MiB). Filter \`entity_ids\` or use \`render_preview_svg\` with \`path\` for a disk-only export.`,
    );
  }
}

export function assertPreviewPngSize(
  png: Buffer | Uint8Array,
  maxBytes: number = MAX_PREVIEW_PNG_BYTES,
): void {
  if (png.byteLength > maxBytes) {
    throw new Error(
      `PNG preview size (${png.byteLength} bytes) exceeds inline limit of ${maxBytes} bytes (MAX_PREVIEW_PNG_BYTES). Pass \`path\` and omit the include_content option for a disk-only export, or reduce preview dimensions.`,
    );
  }
}

export class Renderer {
  renderSvg(entities: readonly Entity[], options?: RendererOptions): string {
    const projected: Entity2D[] = [];
    for (const entity of entities) projected.push(...projectEntityTo2d(entity, options?.view, options?.viewStandard));
    return entitiesToSvg(projected, options);
  }

  renderBase64Preview(entities: readonly Entity[], options?: RendererOptions) {
    return toSvgPreview(this.renderSvg(entities, options));
  }

  async renderImagePreviewBuffer(
    entities: readonly Entity[],
    width = 512,
    height = 512,
    options?: RenderImagePreviewOptions,
  ): Promise<{ mimeType: string; buffer: Buffer; svg?: string }> {
    validatePreviewDimensions(width, height);
    const svg = this.renderSvg(entities, options);
    assertPreviewSvgSize(svg);
    try {
      const sharp = (await import("sharp")).default;
      const bg = { r: 255, g: 255, b: 255 };
      // Ensure explicit pixel width/height on root <svg> so large mm/m viewBoxes (e.g. 53000x29000) never exceed librsvg pixel limits
      const sizedSvg = svg.replace(/<svg\b([^>]*)>/, (m, attrs) =>
        /\bwidth\s*=/.test(attrs) ? m : `<svg${attrs} width="${width}" height="${height}">`,
      );
      const png = await sharp(Buffer.from(sizedSvg, "utf8"))
        .resize(width, height, { fit: "contain", background: { ...bg, alpha: 1 } })
        .flatten({ background: bg })
        .png()
        .toBuffer();
      return options?.includeSvg === true
        ? { mimeType: "image/png", buffer: png, svg }
        : { mimeType: "image/png", buffer: png };
    } catch {
      return { mimeType: "image/svg+xml", buffer: Buffer.from(svg, "utf8"), svg };
    }
  }

  async renderImagePreview(
    entities: readonly Entity[],
    width = 512,
    height = 512,
    options?: RenderImagePreviewOptions,
  ): Promise<{ mimeType: string; imageBase64: string; svg?: string }> {
    const rendered = await this.renderImagePreviewBuffer(entities, width, height, options);
    if (rendered.mimeType === "image/png") {
      assertPreviewPngSize(rendered.buffer, options?.maxPngBytes ?? MAX_PREVIEW_PNG_BYTES);
    }
    return rendered.svg !== undefined
      ? { mimeType: rendered.mimeType, imageBase64: rendered.buffer.toString("base64"), svg: rendered.svg }
      : { mimeType: rendered.mimeType, imageBase64: rendered.buffer.toString("base64") };
  }
}
