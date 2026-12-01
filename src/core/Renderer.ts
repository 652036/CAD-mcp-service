import type { Entity, Entity2D } from "./types.js";
import { entitiesToSvg, type SvgRenderOptions } from "../tools/preview/svgPreview.js";
import { is3dEntity } from "../utils/entityKinds.js";

export type ProjectionView =
  | "top"
  | "bottom"
  | "front"
  | "back"
  | "right"
  | "left"
  | "isometric";

export interface RendererOptions extends SvgRenderOptions {
  view?: string;
  viewStandard?: string;
}

const COS30 = Math.cos(Math.PI / 6); // ~0.8660254
const SIN30 = 0.5;

export function normalizeProjectionView(
  view?: string,
  viewStandard?: string,
): ProjectionView {
  const v = (view ?? "top").trim().toLowerCase();
  const isFirstAngle = (viewStandard ?? "").toLowerCase().includes("first");
  if (v === "front" || v === "elevation" || v === "xz") return "front";
  if (v === "back" || v === "rear") return "back";
  if (v === "right" || v === "yz" || v === "side") return isFirstAngle ? "left" : "right";
  if (v === "left") return isFirstAngle ? "right" : "left";
  if (v === "bottom") return "bottom";
  if (v === "isometric" || v === "iso" || v === "3d" || v === "perspective") return "isometric";
  return "top";
}

function projectPoint3d(
  x: number,
  y: number,
  z: number,
  view: ProjectionView,
): [number, number] {
  switch (view) {
    case "top":
      return [x, y];
    case "bottom":
      return [x, -y];
    case "front":
      return [x, z];
    case "back":
      return [-x, z];
    case "right":
      return [y, z];
    case "left":
      return [-y, z];
    case "isometric":
      return [(x - y) * COS30, (x + y) * SIN30 + z];
  }
}

function extractBBox3d(entity: Entity): {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
} | null {
  const bbox = entity.properties?.bbox as
    | { min?: number[]; max?: number[] }
    | undefined;
  if (
    bbox &&
    Array.isArray(bbox.min) &&
    Array.isArray(bbox.max) &&
    bbox.min.length >= 3 &&
    bbox.max.length >= 3 &&
    bbox.min.every(Number.isFinite) &&
    bbox.max.every(Number.isFinite)
  ) {
    const w = Math.max(0, bbox.max[0] - bbox.min[0]);
    const h = Math.max(0, bbox.max[1] - bbox.min[1]);
    const d = Math.max(0, bbox.max[2] - bbox.min[2]);
    if (w > 0 || h > 0 || d > 0) {
      return {
        x: bbox.min[0],
        y: bbox.min[1],
        z: bbox.min[2],
        w,
        h,
        d,
      };
    }
  }
  return null;
}

function projectBoxTo2d(
  entity: Entity,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
  view: ProjectionView,
): Entity2D[] {
  const baseProps = { ...(entity.properties ?? {}), projectedFrom: entity.type, projectedView: view };
  if (view === "top") {
    return [{ id: entity.id, type: "rectangle", coords: [x, y, w, h], layer: entity.layer, properties: baseProps }];
  }
  if (view === "bottom") {
    return [{ id: entity.id, type: "rectangle", coords: [x, -(y + h), w, h], layer: entity.layer, properties: baseProps }];
  }
  if (view === "front") {
    return [{ id: entity.id, type: "rectangle", coords: [x, z, w, d], layer: entity.layer, properties: baseProps }];
  }
  if (view === "back") {
    return [{ id: entity.id, type: "rectangle", coords: [-(x + w), z, w, d], layer: entity.layer, properties: baseProps }];
  }
  if (view === "right") {
    return [{ id: entity.id, type: "rectangle", coords: [y, z, h, d], layer: entity.layer, properties: baseProps }];
  }
  if (view === "left") {
    return [{ id: entity.id, type: "rectangle", coords: [-(y + h), z, h, d], layer: entity.layer, properties: baseProps }];
  }

  // Isometric wireframe + faces: 8 vertices, 12 edges
  const corners3d: Array<[number, number, number]> = [
    [x, y, z],
    [x + w, y, z],
    [x + w, y + h, z],
    [x, y + h, z],
    [x, y, z + d],
    [x + w, y, z + d],
    [x + w, y + h, z + d],
    [x, y + h, z + d],
  ];
  const pts = corners3d.map(([px, py, pz]) => projectPoint3d(px, py, pz, "isometric"));
  const edges: Array<[number, number]> = [
    [0, 1], [1, 2], [2, 3], [3, 0], // bottom
    [4, 5], [5, 6], [6, 7], [7, 4], // top
    [0, 4], [1, 5], [2, 6], [3, 7], // verticals
  ];
  return edges.map(([a, b], idx) => ({
    id: `${entity.id}:edge:${idx}`,
    type: "line" as const,
    coords: [pts[a][0], pts[a][1], pts[b][0], pts[b][1]],
    layer: entity.layer,
    properties: baseProps,
  }));
}

function projectCylinderLikeTo2d(
  entity: Entity,
  cx: number,
  cy: number,
  cz: number,
  rBottom: number,
  rTop: number,
  height: number,
  view: ProjectionView,
): Entity2D[] {
  const baseProps = { ...(entity.properties ?? {}), projectedFrom: entity.type, projectedView: view };
  const rMax = Math.max(Math.abs(rBottom), Math.abs(rTop), 0.1);
  const rMin = Math.min(Math.abs(rBottom), Math.abs(rTop));

  if (view === "top" || view === "bottom") {
    const py = view === "top" ? cy : -cy;
    const out: Entity2D[] = [
      { id: entity.id, type: "circle", coords: [cx, py, rMax], layer: entity.layer, properties: baseProps },
    ];
    if (rMin > 1e-6 && Math.abs(rMax - rMin) > 1e-6) {
      out.push({
        id: `${entity.id}:inner`,
        type: "circle",
        coords: [cx, py, rMin],
        layer: entity.layer,
        properties: baseProps,
      });
    }
    return out;
  }

  if (view === "front" || view === "back" || view === "right" || view === "left") {
    const [u0, v0] = projectPoint3d(cx, cy, cz, view);
    const rb = Math.abs(rBottom);
    const rt = Math.abs(rTop);
    if (Math.abs(rb - rt) < 1e-6) {
      return [
        {
          id: entity.id,
          type: "rectangle",
          coords: [u0 - rb, v0, rb * 2, height],
          layer: entity.layer,
          properties: baseProps,
        },
      ];
    }
    // Trapezoid / triangle silhouette for cone or frustum
    const polyCoords =
      rt > 1e-6
        ? [u0 - rb, v0, u0 + rb, v0, u0 + rt, v0 + height, u0 - rt, v0 + height]
        : [u0 - rb, v0, u0 + rb, v0, u0, v0 + height];
    return [
      {
        id: entity.id,
        type: "polygon",
        coords: polyCoords,
        layer: entity.layer,
        properties: { ...baseProps, closed: true },
      },
    ];
  }

  // Isometric cylinder / cone
  const [bu, bv] = projectPoint3d(cx, cy, cz, "isometric");
  const [tu, tv] = projectPoint3d(cx, cy, cz + height, "isometric");
  const rxB = Math.abs(rBottom) * COS30;
  const ryB = Math.abs(rBottom) * SIN30;
  const rxT = Math.abs(rTop) * COS30;
  const ryT = Math.abs(rTop) * SIN30;
  const out: Entity2D[] = [];
  if (rxB > 1e-6) {
    out.push({
      id: `${entity.id}:bottom`,
      type: "ellipse",
      coords: [bu, bv, rxB, ryB, 0],
      layer: entity.layer,
      properties: baseProps,
    });
  }
  if (rxT > 1e-6) {
    out.push({
      id: `${entity.id}:top`,
      type: "ellipse",
      coords: [tu, tv, rxT, ryT, 0],
      layer: entity.layer,
      properties: baseProps,
    });
  }
  out.push(
    {
      id: `${entity.id}:left`,
      type: "line",
      coords: [bu - rxB, bv, tu - rxT, tv],
      layer: entity.layer,
      properties: baseProps,
    },
    {
      id: `${entity.id}:right`,
      type: "line",
      coords: [bu + rxB, bv, tu + rxT, tv],
      layer: entity.layer,
      properties: baseProps,
    },
  );
  return out;
}

export function projectEntityTo2d(
  entity: Entity,
  viewInput?: string,
  viewStandard?: string,
): Entity2D[] {
  if (!is3dEntity(entity)) {
    return [entity];
  }
  const view = normalizeProjectionView(viewInput, viewStandard);
  const c = entity.coords;
  const baseProps = { ...(entity.properties ?? {}), projectedFrom: entity.type, projectedView: view };

  switch (entity.type) {
    case "box":
    case "boolean_result": {
      const bbox = extractBBox3d(entity);
      if (bbox) {
        return projectBoxTo2d(entity, bbox.x, bbox.y, bbox.z, bbox.w, bbox.h, bbox.d, view);
      }
      const x = c[0] ?? 0;
      const y = c[1] ?? 0;
      const z = c[2] ?? 0;
      const w = Math.abs(c[3] ?? 10);
      const h = Math.abs(c[4] ?? 10);
      const d = Math.abs(c[5] ?? 10);
      return projectBoxTo2d(entity, x, y, z, w, h, d, view);
    }
    case "sphere": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const cz = c[2] ?? 0;
      const r = Math.max(Math.abs(c[3] ?? 1), 0.1);
      const [u, v] = projectPoint3d(cx, cy, cz, view);
      const out: Entity2D[] = [
        { id: entity.id, type: "circle", coords: [u, v, r], layer: entity.layer, properties: baseProps },
      ];
      if (view === "isometric") {
        out.push({
          id: `${entity.id}:equator`,
          type: "ellipse",
          coords: [u, v, r, r * SIN30, 0],
          layer: entity.layer,
          properties: baseProps,
        });
      }
      return out;
    }
    case "cylinder": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const cz = c[2] ?? 0;
      const r = Math.max(Math.abs(c[3] ?? 1), 0.1);
      const height = Math.max(Math.abs(c[4] ?? 1), 0.1);
      return projectCylinderLikeTo2d(entity, cx, cy, cz, r, r, height, view);
    }
    case "cone": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const cz = c[2] ?? 0;
      const rBottom = Math.abs(c[3] ?? 1);
      const rTop = Math.abs(c[4] ?? 0);
      const height = Math.max(Math.abs(c[5] ?? 1), 0.1);
      return projectCylinderLikeTo2d(entity, cx, cy, cz, rBottom, rTop, height, view);
    }
    case "torus": {
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const cz = c[2] ?? 0;
      const majorR = Math.max(Math.abs(c[3] ?? 5), 0.1);
      const minorR = Math.max(Math.abs(c[4] ?? 1), 0.1);
      const outerR = majorR + minorR;
      const innerR = Math.max(0.05, majorR - minorR);
      if (view === "top" || view === "bottom") {
        const py = view === "top" ? cy : -cy;
        return [
          { id: `${entity.id}:outer`, type: "circle", coords: [cx, py, outerR], layer: entity.layer, properties: baseProps },
          { id: `${entity.id}:inner`, type: "circle", coords: [cx, py, innerR], layer: entity.layer, properties: baseProps },
        ];
      }
      if (view === "isometric") {
        const [u, v] = projectPoint3d(cx, cy, cz, "isometric");
        return [
          { id: `${entity.id}:outer`, type: "ellipse", coords: [u, v, outerR * COS30, outerR * SIN30 + minorR * 0.4, 0], layer: entity.layer, properties: baseProps },
          { id: `${entity.id}:inner`, type: "ellipse", coords: [u, v, innerR * COS30, innerR * SIN30, 0], layer: entity.layer, properties: baseProps },
        ];
      }
      const [u, v] = projectPoint3d(cx, cy, cz, view);
      return [
        {
          id: entity.id,
          type: "rectangle",
          coords: [u - outerR, v - minorR, outerR * 2, minorR * 2],
          layer: entity.layer,
          properties: { ...baseProps, cornerRadius: minorR },
        },
      ];
    }
    case "prism": {
      const bbox = extractBBox3d(entity);
      if (bbox) {
        return projectBoxTo2d(entity, bbox.x, bbox.y, bbox.z, bbox.w, bbox.h, bbox.d, view);
      }
      if (c.length >= 6) {
        return projectBoxTo2d(entity, c[0], c[1], c[2], Math.abs(c[3]), Math.abs(c[4]), Math.abs(c[5]), view);
      }
      const x = c[0] ?? 0;
      const y = c[1] ?? 0;
      const w = Math.max(Math.abs(c[2] ?? 10), 0.1);
      const h = Math.max(Math.abs(c[3] ?? 10), 0.1);
      const depth = Math.max(Math.abs(c[4] ?? 10), 0.1);
      return projectBoxTo2d(entity, x, y, 0, w, h, depth, view);
    }
    case "revolution": {
      const bbox = extractBBox3d(entity);
      if (bbox) {
        const cx = bbox.x + bbox.w / 2;
        const cy = bbox.y + bbox.h / 2;
        const r = Math.max(bbox.w / 2, bbox.h / 2, 0.5);
        const height = Math.max(bbox.d, 0.5);
        return projectCylinderLikeTo2d(entity, cx, cy, bbox.z, r, r, height, view);
      }
      const cx = c[0] ?? 0;
      const cy = c[1] ?? 0;
      const propR =
        typeof entity.properties?.outerRadius === "number" && entity.properties.outerRadius > 0
          ? entity.properties.outerRadius
          : typeof entity.properties?.radius === "number" && entity.properties.radius > 0
            ? entity.properties.radius
            : 0;
      const propH =
        typeof entity.properties?.height === "number" && entity.properties.height > 0
          ? entity.properties.height
          : 0;
      const rawR = Math.abs(c[2] ?? 0);
      const rawH = Math.abs(c[3] ?? 0);
      const r = Math.max(propR, rawR, 1);
      const height = Math.max(propH, rawH, r);
      return projectCylinderLikeTo2d(entity, cx, cy, 0, r, r, height, view);
    }
  }
  throw new Error(`Unsupported 3D entity type: ${(entity as Entity).type}`);
}

export class Renderer {
  renderSvg(entities: readonly Entity[], options?: RendererOptions): string {
    const projected: Entity2D[] = [];
    for (const entity of entities) {
      projected.push(...projectEntityTo2d(entity, options?.view, options?.viewStandard));
    }
    return entitiesToSvg(projected, options);
  }

  renderBase64Preview(
    entities: readonly Entity[],
    options?: RendererOptions,
  ): {
    mimeType: string;
    imageBase64: string;
    svg: string;
  } {
    const svg = this.renderSvg(entities, options);
    return {
      mimeType: "image/svg+xml",
      imageBase64: Buffer.from(svg, "utf8").toString("base64"),
      svg,
    };
  }

  async renderImagePreview(
    entities: readonly Entity[],
    width = 512,
    height = 512,
    options?: RendererOptions,
  ): Promise<{
    mimeType: string;
    imageBase64: string;
    svg: string;
  }> {
    const svg = this.renderSvg(entities, options);
    try {
      const sharp = (await import("sharp")).default;
      const png = await sharp(Buffer.from(svg, "utf8"))
        .resize(width, height, {
          fit: "contain",
          background: { r: 255, g: 255, b: 255, alpha: 1 },
        })
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .png()
        .toBuffer();
      return {
        mimeType: "image/png",
        imageBase64: png.toString("base64"),
        svg,
      };
    } catch {
      return {
        mimeType: "image/svg+xml",
        imageBase64: Buffer.from(svg, "utf8").toString("base64"),
        svg,
      };
    }
  }
}
