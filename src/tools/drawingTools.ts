import { writeFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DrawingRecord, DrawingViewRecord, Entity, Entity2D } from "../core/types.js";
import { projectEntityTo2d, type RendererOptions } from "../core/Renderer.js";
import type { CadSession } from "../session/index.js";
import { buildPdfFromSvg } from "../utils/pdfWriter.js";
import { computeBBox, entitiesToSvg, type BBox } from "./preview/svgPreview.js";
import { mcpJson } from "./mcpJson.js";

const FONT_FAMILY = "Microsoft YaHei, SimHei, PingFang SC, Noto Sans CJK SC, Arial, sans-serif";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const pointSchema = z.object({ x: z.number(), y: z.number() });

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function getVisibleEntities(session: CadSession, entityIds?: string[]): Entity[] {
  const layers = session.sceneGraph.getLayers();
  const set = entityIds?.length ? new Set(entityIds) : null;
  return session.sceneGraph.listEntities().filter((entity) => {
    if (set && !set.has(entity.id)) return false;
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

function getSessionRenderOptions(
  session: CadSession,
  overrides?: Partial<RendererOptions>,
): RendererOptions {
  const visualStyleParam = session.parametricEngine.getParameter("visual_style");
  const viewStandardParam = session.parametricEngine.getParameter("view_standard");
  return {
    visualStyle:
      typeof visualStyleParam?.value === "string" ? visualStyleParam.value : undefined,
    viewStandard:
      typeof viewStandardParam?.value === "string" ? viewStandardParam.value : undefined,
    layerColors: getLayerColorMap(session),
    ...overrides,
  };
}

function transformProjected2d(
  entities: Entity2D[],
  scale: number,
  position: [number, number],
): Entity2D[] {
  const [tx, ty] = position;
  return entities.map((e) => {
    const c = e.coords;
    let next: number[];
    let nextProps = e.properties;
    switch (e.type) {
      case "circle":
        next = [c[0] * scale + tx, c[1] * scale + ty, c[2] * scale];
        break;
      case "arc":
        next = [c[0] * scale + tx, c[1] * scale + ty, c[2] * scale, c[3], c[4]];
        break;
      case "ellipse":
        next = [c[0] * scale + tx, c[1] * scale + ty, c[2] * scale, c[3] * scale, c[4] ?? 0];
        break;
      case "rectangle":
        next = [c[0] * scale + tx, c[1] * scale + ty, c[2] * scale, c[3] * scale];
        if (typeof e.properties?.cornerRadius === "number" && e.properties.cornerRadius > 0) {
          nextProps = { ...e.properties, cornerRadius: e.properties.cornerRadius * scale };
        }
        break;
      case "text":
      case "mtext":
        next = [c[0] * scale + tx, c[1] * scale + ty];
        if (e.properties) {
          nextProps = {
            ...e.properties,
            ...(typeof e.properties.height === "number" ? { height: e.properties.height * scale } : {}),
            ...(typeof e.properties.width === "number" ? { width: e.properties.width * scale } : {}),
          };
        }
        break;
      default:
        next = c.map((val, idx) => val * scale + (idx % 2 === 0 ? tx : ty));
        break;
    }
    return { ...e, coords: next, ...(nextProps !== e.properties ? { properties: nextProps } : {}) };
  });
}

function extractClippedInnerSvg(svg: string): string {
  const gOpen = svg.indexOf('<g clip-path="url(#cad-vp-clip)">');
  if (gOpen >= 0) {
    const contentStart = gOpen + '<g clip-path="url(#cad-vp-clip)">'.length;
    const gClose = svg.lastIndexOf("</g>");
    if (gClose > contentStart) {
      return svg.slice(contentStart, gClose).trim();
    }
  }
  const openEnd = svg.indexOf(">");
  const closeStart = svg.lastIndexOf("</svg>");
  if (openEnd >= 0 && closeStart > openEnd) {
    return svg.slice(openEnd + 1, closeStart).trim();
  }
  return "";
}

function mergeBBox(target: BBox | null, next: BBox | null): BBox | null {
  if (!next) return target;
  if (!target) return { ...next };
  return {
    minX: Math.min(target.minX, next.minX),
    minY: Math.min(target.minY, next.minY),
    maxX: Math.max(target.maxX, next.maxX),
    maxY: Math.max(target.maxY, next.maxY),
  };
}

function resolveViewProjectionSpec(
  drawing: DrawingRecord,
  view: DrawingViewRecord,
): { projectionView: string; displayLabel: string; viewKind?: string } {
  const rawType = (view.viewType ?? "front").trim().toLowerCase();
  const viewKind =
    typeof view.options?.viewKind === "string" ? view.options.viewKind.toLowerCase() : undefined;

  const parentViewId =
    typeof view.options?.parentViewId === "string" ? view.options.parentViewId : undefined;
  const parentView = parentViewId
    ? drawing.views.find((v) => v.id === parentViewId)
    : undefined;
  const parentType = parentView ? (parentView.viewType ?? "front").trim().toLowerCase() : undefined;

  if (rawType === "add_section_view" || rawType === "section" || viewKind === "section") {
    const proj =
      parentType && !["add_section_view", "section", "add_detail_view", "detail"].includes(parentType)
        ? parentType
        : "front";
    return { projectionView: proj, displayLabel: "SECTION", viewKind: "section" };
  }
  if (rawType === "add_detail_view" || rawType === "detail" || viewKind === "detail") {
    const proj =
      parentType && !["add_detail_view", "detail"].includes(parentType)
        ? parentType
        : "front";
    return { projectionView: proj, displayLabel: "DETAIL", viewKind: "detail" };
  }
  if (rawType === "add_auxiliary_view" || rawType === "auxiliary" || viewKind === "auxiliary") {
    const dir =
      typeof view.options?.direction === "string"
        ? view.options.direction.trim().toLowerCase()
        : "";
    const validDirs = new Set([
      "top",
      "bottom",
      "front",
      "back",
      "right",
      "left",
      "isometric",
      "iso",
      "elevation",
      "side",
    ]);
    return {
      projectionView: validDirs.has(dir) ? dir : "isometric",
      displayLabel: dir ? `AUXILIARY (${dir.toUpperCase()})` : "AUXILIARY",
      viewKind: "auxiliary",
    };
  }
  if (rawType === "map_layout") {
    return { projectionView: "top", displayLabel: "MAP LAYOUT" };
  }
  return { projectionView: rawType, displayLabel: rawType.toUpperCase() };
}

function resolveViewTargetEntities(
  session: CadSession,
  view: DrawingViewRecord,
  thisAnnotationIds: ReadonlySet<string>,
  otherAnnotationIds: ReadonlySet<string>,
): Entity[] {
  const layers = session.sceneGraph.getLayers();
  const isVisible = (e: Entity): boolean => layers.get(e.layer ?? "0")?.visible !== false;

  const optSolidIds = Array.isArray(view.options?.solidIds)
    ? (view.options.solidIds as unknown[]).filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
  if (optSolidIds.length > 0) {
    const seen = new Set<string>();
    const out: Entity[] = [];
    for (const id of optSolidIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const ent = session.sceneGraph.getEntity(id);
      if (ent && isVisible(ent)) out.push(ent);
    }
    return out;
  }

  const optSolidId =
    typeof view.options?.solidId === "string" && view.options.solidId.trim().length > 0
      ? view.options.solidId.trim()
      : undefined;
  const targetId = optSolidId ?? view.sourceId;

  if (targetId && targetId !== "scene") {
    const ent = session.sceneGraph.getEntity(targetId);
    return ent && isVisible(ent) ? [ent] : [];
  }

  // Whole-scene view: include visible entities except other drawings' annotations
  // (and exclude this drawing's own annotations which are rendered in the drawing annotation layer)
  return session.sceneGraph.listEntities().filter((ent) => {
    if (!isVisible(ent)) return false;
    if (otherAnnotationIds.has(ent.id)) return false;
    if (thisAnnotationIds.has(ent.id)) return false;
    return true;
  });
}

export interface RenderedViewSummary {
  id: string;
  viewType: string;
  sourceId: string;
  scale: number;
  position: [number, number];
  entityCount: number;
}

export function renderDrawingCompositeSvg(
  session: CadSession,
  drawing: DrawingRecord,
  sheetScale?: number,
): {
  svg: string;
  renderedEntityCount: number;
  annotationCount: number;
  viewSummaries: RenderedViewSummary[];
} {
  const baseRenderOptions = getSessionRenderOptions(session);

  // Fallback when drawing has no configured views: render full visible scene
  if (drawing.views.length === 0) {
    const entities = getVisibleEntities(session);
    const svg = session.renderer.renderSvg(entities, baseRenderOptions);
    return {
      svg,
      renderedEntityCount: entities.length,
      annotationCount: drawing.annotations.length,
      viewSummaries: [],
    };
  }

  const thisAnnotationIds = new Set(drawing.annotations);
  const otherAnnotationIds = new Set<string>();
  for (const other of session.drawingManager.listDrawings()) {
    if (other.id === drawing.id) continue;
    for (const annId of other.annotations) {
      if (!thisAnnotationIds.has(annId)) {
        otherAnnotationIds.add(annId);
      }
    }
  }

  const layers = session.sceneGraph.getLayers();
  const isVisible = (e: Entity): boolean => layers.get(e.layer ?? "0")?.visible !== false;

  const annotationEntities: Entity2D[] = [];
  for (const annId of drawing.annotations) {
    const ent = session.sceneGraph.getEntity(annId);
    if (ent && isVisible(ent)) {
      annotationEntities.push(...projectEntityTo2d(ent, "top", baseRenderOptions.viewStandard));
    }
  }

  const globalMultiplier =
    typeof sheetScale === "number" && Number.isFinite(sheetScale) && sheetScale > 0
      ? sheetScale
      : 1;

  type PreparedView = {
    view: DrawingViewRecord;
    label: string;
    entities: Entity2D[];
    frameBBox: BBox;
    labelHeight: number;
    effectivePosition: [number, number];
    effectiveScale: number;
    sourceEntityCount: number;
  };

  const preparedViews: PreparedView[] = [];
  const usedDefaultOrigin = { count: 0, nextX: 0 };
  let totalRenderedEntities = 0;

  for (const view of drawing.views) {
    const targetEntities = resolveViewTargetEntities(
      session,
      view,
      thisAnnotationIds,
      otherAnnotationIds,
    );
    const spec = resolveViewProjectionSpec(drawing, view);
    const projectedRaw: Entity2D[] = [];
    for (const ent of targetEntities) {
      projectedRaw.push(...projectEntityTo2d(ent, spec.projectionView, baseRenderOptions.viewStandard));
    }

    const viewScale =
      typeof view.scale === "number" && Number.isFinite(view.scale) && view.scale > 0
        ? view.scale
        : 1;
    const effScale = viewScale * globalMultiplier;

    let posX = typeof view.position?.[0] === "number" && Number.isFinite(view.position[0]) ? view.position[0] : 0;
    let posY = typeof view.position?.[1] === "number" && Number.isFinite(view.position[1]) ? view.position[1] : 0;

    // If multiple views were added with default position [0, 0], auto-offset horizontally so they don't overlap
    const isDefaultOrigin = Math.abs(posX) < 1e-9 && Math.abs(posY) < 1e-9;
    if (isDefaultOrigin) {
      if (usedDefaultOrigin.count > 0) {
        const rawBBox = computeBBox(projectedRaw);
        const rawMinX = rawBBox ? rawBBox.minX * effScale : 0;
        posX = usedDefaultOrigin.nextX - rawMinX;
      }
      usedDefaultOrigin.count++;
    }

    const transformed = transformProjected2d(projectedRaw, effScale, [posX, posY]);
    totalRenderedEntities += targetEntities.length;

    const contentBBox = computeBBox(transformed) ?? {
      minX: posX,
      minY: posY,
      maxX: posX + 40,
      maxY: posY + 30,
    };
    const contentW = Math.max(contentBBox.maxX - contentBBox.minX, 1);
    const contentH = Math.max(contentBBox.maxY - contentBBox.minY, 1);
    const viewSpan = Math.max(contentW, contentH);
    const vPad = Math.max(4, viewSpan * 0.08);
    const labelHeight = Math.max(4, Math.min(viewSpan * 0.08, 24));

    const frameBBox: BBox = {
      minX: contentBBox.minX - vPad,
      minY: contentBBox.minY - vPad,
      maxX: contentBBox.maxX + vPad,
      maxY: contentBBox.maxY + vPad,
    };

    if (isDefaultOrigin) {
      usedDefaultOrigin.nextX = frameBBox.maxX + Math.max(12, vPad * 2.5);
    }

    const scaleText = Number(viewScale.toFixed(4)).toString();
    const label = `${spec.displayLabel} (Scale ${scaleText})`;

    preparedViews.push({
      view,
      label,
      entities: transformed,
      frameBBox,
      labelHeight,
      effectivePosition: [posX, posY],
      effectiveScale: effScale,
      sourceEntityCount: targetEntities.length,
    });
  }

  let globalBBox: BBox | null = null;
  for (const pv of preparedViews) {
    globalBBox = mergeBBox(globalBBox, {
      minX: pv.frameBBox.minX,
      minY: pv.frameBBox.minY - pv.labelHeight * 1.8,
      maxX: pv.frameBBox.maxX,
      maxY: pv.frameBBox.maxY,
    });
  }
  globalBBox = mergeBBox(globalBBox, computeBBox(annotationEntities));

  if (!globalBBox) {
    globalBBox = { minX: 0, minY: 0, maxX: 100, maxY: 100 };
  }

  const rawW = Math.max(globalBBox.maxX - globalBBox.minX, 1);
  const rawH = Math.max(globalBBox.maxY - globalBBox.minY, 1);
  const span = Math.max(rawW, rawH);
  const sheetPad = Math.max(4, span * 0.04);

  const sheetViewport: BBox = {
    minX: globalBBox.minX - sheetPad,
    minY: globalBBox.minY - sheetPad,
    maxX: globalBBox.maxX + sheetPad,
    maxY: globalBBox.maxY + sheetPad,
  };
  const ox = sheetViewport.minX;
  const oy = sheetViewport.minY;
  const w = sheetViewport.maxX - sheetViewport.minX;
  const h = sheetViewport.maxY - sheetViewport.minY;
  const yFlip = (y: number): number => h - (y - oy);

  const borderSw = Math.max(0.25, Math.min(span * 0.0022, 12));
  const labelFontSize = Math.max(3.5, Math.min(span * 0.024, 64));
  const dashPattern = `${(borderSw * 6).toFixed(2)} ${(borderSw * 3).toFixed(2)}`;

  const groupParts: string[] = [];
  const viewSummaries: RenderedViewSummary[] = [];

  for (const pv of preparedViews) {
    const viewSvg =
      pv.entities.length > 0
        ? entitiesToSvg(pv.entities, { ...baseRenderOptions, viewportBounds: sheetViewport })
        : "";
    const viewInner = viewSvg ? extractClippedInnerSvg(viewSvg) : "";

    const fx = pv.frameBBox.minX;
    const fyTop = yFlip(pv.frameBBox.maxY);
    const fyBottom = yFlip(pv.frameBBox.minY);
    const fw = pv.frameBBox.maxX - pv.frameBBox.minX;
    const fh = pv.frameBBox.maxY - pv.frameBBox.minY;

    const borderRect = `<rect class="cad-view-border" x="${fx}" y="${fyTop}" width="${fw}" height="${fh}" fill="none" stroke="#667799" stroke-width="${borderSw}" stroke-dasharray="${dashPattern}"/>`;
    const labelText = `<text class="cad-view-label" x="${fx + fw / 2}" y="${fyBottom + labelFontSize * 1.15}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${labelFontSize}" fill="#223344">${escapeXml(pv.label)}</text>`;
    const emptyNote =
      pv.entities.length === 0
        ? `<text x="${fx + fw / 2}" y="${fyTop + fh / 2}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${labelFontSize * 0.85}" fill="#888888">No geometry</text>`
        : "";

    groupParts.push(
      [
        `  <g class="cad-drawing-view" data-view-id="${escapeXml(pv.view.id)}" data-view-type="${escapeXml(pv.view.viewType)}" data-source-id="${escapeXml(pv.view.sourceId)}" data-scale="${pv.view.scale}" data-position="${pv.effectivePosition[0]},${pv.effectivePosition[1]}">`,
        `    ${borderRect}`,
        viewInner ? `    ${viewInner}` : "",
        emptyNote ? `    ${emptyNote}` : "",
        `    ${labelText}`,
        `  </g>`,
      ]
        .filter(Boolean)
        .join("\n"),
    );

    viewSummaries.push({
      id: pv.view.id,
      viewType: pv.view.viewType,
      sourceId: pv.view.sourceId,
      scale: pv.view.scale,
      position: pv.effectivePosition,
      entityCount: pv.sourceEntityCount,
    });
  }

  if (annotationEntities.length > 0) {
    const annSvg = entitiesToSvg(annotationEntities, {
      ...baseRenderOptions,
      viewportBounds: sheetViewport,
    });
    const annInner = extractClippedInnerSvg(annSvg);
    if (annInner) {
      groupParts.push(
        `  <g class="cad-drawing-annotations" data-count="${annotationEntities.length}">\n    ${annInner}\n  </g>`,
      );
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${ox} 0 ${w} ${h}">\n${groupParts.join("\n")}\n</svg>`;

  return {
    svg,
    renderedEntityCount: totalRenderedEntities + annotationEntities.length,
    annotationCount: annotationEntities.length,
    viewSummaries,
  };
}

function computeViewProjectionSnapshot(
  session: CadSession,
  sourceId: string,
  viewType: string,
  scale: number,
  position: [number, number],
): Record<string, unknown> {
  const viewStandardParam = session.parametricEngine.getParameter("view_standard");
  const viewStandard =
    typeof viewStandardParam?.value === "string" ? viewStandardParam.value : undefined;

  let sourceEntities: Entity[];
  let missingSource = false;
  if (sourceId === "scene") {
    sourceEntities = getVisibleEntities(session);
  } else {
    const entity = session.sceneGraph.getEntity(sourceId);
    if (entity) {
      sourceEntities = [entity];
    } else {
      sourceEntities = [];
      missingSource = true;
    }
  }

  const projectedRaw: Entity2D[] = [];
  for (const ent of sourceEntities) {
    projectedRaw.push(...projectEntityTo2d(ent, viewType, viewStandard));
  }
  const projected = transformProjected2d(projectedRaw, scale, position);
  const projectedBounds = computeBBox(projected);

  return {
    missingSource,
    sourceEntityCount: sourceEntities.length,
    sourceEntityIds: sourceEntities.map((e) => e.id),
    sourceCoordsSignature: sourceEntities.map((e) => ({
      id: e.id,
      type: e.type,
      coords: [...e.coords],
    })),
    projectedEntityCount: projected.length,
    projectedBounds,
    projectedPreview: projected.map((p) => ({
      id: p.id,
      type: p.type,
      coords: p.coords,
    })),
    updatedAt: new Date().toISOString(),
  };
}

function resolveViewportSpec(
  session: CadSession,
  viewportArg?: string,
): { bounds?: BBox; viewType?: string } {
  if (!viewportArg) return {};
  const entities = session.sceneGraph.listEntities();
  const vp = entities.find(
    (e) =>
      e.type === "viewport" &&
      (e.id === viewportArg || e.properties?.name === viewportArg),
  );
  if (vp && vp.coords.length >= 4) {
    const [x, y, w, h] = vp.coords;
    return {
      bounds: {
        minX: x,
        minY: y,
        maxX: x + w,
        maxY: y + h,
      },
      viewType: typeof vp.properties?.viewType === "string" ? vp.properties.viewType : undefined,
    };
  }
  // Support inline "x,y,w,h" syntax as fallback
  const nums = viewportArg.split(",").map((s) => Number(s.trim()));
  if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
    return {
      bounds: {
        minX: nums[0],
        minY: nums[1],
        maxX: nums[0] + nums[2],
        maxY: nums[1] + nums[3],
      },
    };
  }
  return {};
}

export const DRAWING_TOOL_NAMES = [
  "create_viewport",
  "set_view_standard",
  "set_visual_style",
  "create_drawing",
  "add_view",
  "add_section_view",
  "add_detail_view",
  "add_auxiliary_view",
  "update_drawing_views",
  "render_preview",
  "generate_pdf",
  "generate_svg",
] as const;

export function registerDrawingTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "create_viewport",
    {
      description: "Create a viewport entity with optional clipping bounds.",
      inputSchema: {
        name: z.string(),
        view_type: z.string(),
        bounds: z
          .object({
            x: z.number(),
            y: z.number(),
            width: z.number().positive(),
            height: z.number().positive(),
          })
          .optional(),
      },
    },
    async (args) => {
      const coords = args.bounds
        ? [args.bounds.x, args.bounds.y, args.bounds.width, args.bounds.height]
        : [0, 0, 100, 100];
      return mcpJson({
        success: true,
        entity_ids: [
          session.sceneGraph.addEntity({
            type: "viewport",
            coords,
            properties: { name: args.name, viewType: args.view_type },
          } as never),
        ],
      });
    },
  );

  server.registerTool(
    "set_view_standard",
    {
      description: "Store active drawing projection standard (e.g. first_angle, third_angle, ISO, ANSI) applied during rendering and projection.",
      inputSchema: { view_name: z.string() },
    },
    async (args) => {
      session.parametricEngine.setParameter("view_standard", args.view_name);
      return mcpJson({ success: true, data: { view_standard: args.view_name } });
    },
  );

  server.registerTool(
    "set_visual_style",
    {
      description: "Store active visual style (e.g. wireframe, hidden, shaded, conceptual) applied during SVG/PNG rendering.",
      inputSchema: { style: z.string() },
    },
    async (args) => {
      session.parametricEngine.setParameter("visual_style", args.style);
      return mcpJson({ success: true, data: { visual_style: args.style } });
    },
  );

  server.registerTool(
    "create_drawing",
    {
      description: "Create a drawing sheet.",
      inputSchema: { name: z.string(), template: z.string().optional() },
    },
    async (args) =>
      mcpJson({
        success: true,
        data: { drawing: session.drawingManager.createDrawing(args.name, args.template) },
      }),
  );

  const registerView = (
    name: string,
    buildOptions: (args: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    server.registerTool(
      name,
      {
        description: `Add a ${name} to a drawing with projected 2D geometry snapshot.`,
        inputSchema: {
          drawing_id: z.string().min(1),
          solid_id: z.string().optional(),
          parent_view_id: z.string().optional(),
          view_type: z.string().optional(),
          scale: z.number().positive().optional(),
          position: pointSchema.optional(),
          cut_line: z.array(pointSchema).optional(),
          center: pointSchema.optional(),
          direction: z.string().optional(),
        },
      },
      async (args) => {
        try {
          const drawing = session.drawingManager.getDrawing(args.drawing_id);
          if (!drawing) {
            return mcpJson({ success: false, error: `Drawing not found: ${args.drawing_id}` });
          }

          let resolvedSourceId = "scene";
          if (args.solid_id) {
            const target = session.sceneGraph.getEntity(args.solid_id);
            if (!target) {
              return mcpJson({
                success: false,
                error: `Solid or entity not found: ${args.solid_id}`,
              });
            }
            resolvedSourceId = args.solid_id;
          } else if (args.parent_view_id) {
            const parentView = drawing.views.find((v) => v.id === args.parent_view_id);
            if (!parentView) {
              return mcpJson({
                success: false,
                error: `Parent view not found in drawing ${args.drawing_id}: ${args.parent_view_id}`,
              });
            }
            resolvedSourceId = parentView.sourceId;
          }

          const viewType = args.view_type ?? name;
          const scale = args.scale ?? 1;
          const pos: [number, number] = [args.position?.x ?? 0, args.position?.y ?? 0];
          const projection = computeViewProjectionSnapshot(
            session,
            resolvedSourceId,
            viewType,
            scale,
            pos,
          );

          const view = session.drawingManager.addView(
            args.drawing_id,
            resolvedSourceId,
            viewType,
            scale,
            pos,
            {
              ...buildOptions(args as Record<string, unknown>),
              parentViewId: args.parent_view_id,
              ...projection,
            },
          );
          return mcpJson({ success: true, data: { view } });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerView("add_view", (args) => ({ viewType: args.view_type ?? "front" }));
  registerView("add_section_view", (args) => ({ cutLine: args.cut_line, viewKind: "section" }));
  registerView("add_detail_view", (args) => ({ center: args.center, viewKind: "detail" }));
  registerView("add_auxiliary_view", (args) => ({ direction: args.direction, viewKind: "auxiliary" }));

  server.registerTool(
    "update_drawing_views",
    {
      description: "Synchronize drawing views with current scene geometry and recompute 2D projections.",
      inputSchema: { drawing_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const existing = session.drawingManager.getDrawing(args.drawing_id);
        if (!existing) {
          return mcpJson({ success: false, error: `Drawing not found: ${args.drawing_id}` });
        }
        const visibleScene = getVisibleEntities(session);
        const prevRev =
          typeof existing.layoutOptions?.viewRevision === "number"
            ? existing.layoutOptions.viewRevision
            : 0;
        const drawing = session.drawingManager.refreshDrawingViews(
          args.drawing_id,
          (view: DrawingViewRecord) =>
            computeViewProjectionSnapshot(
              session,
              view.sourceId,
              view.viewType,
              view.scale,
              view.position,
            ),
          {
            viewRevision: prevRev + 1,
            lastSyncedAt: new Date().toISOString(),
            sceneEntityCount: visibleScene.length,
            sceneEntityIds: visibleScene.map((e) => e.id),
          },
        );
        return mcpJson({ success: true, data: { drawing } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "render_preview",
    {
      description: "Render current visible scene or selected entities to a base64 PNG/SVG payload using the requested view projection and active visual style.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        view: z.string().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const entities = getVisibleEntities(session, args.entity_ids);
      const view = args.view ?? "isometric";
      const renderOptions = getSessionRenderOptions(session, { view });
      const preview = await session.renderer.renderImagePreview(
        entities,
        args.width ?? 512,
        args.height ?? 512,
        renderOptions,
      );
      return mcpJson({
        success: true,
        data: {
          ...preview,
          view,
          visual_style: renderOptions.visualStyle,
          view_standard: renderOptions.viewStandard,
          width: args.width ?? 512,
          height: args.height ?? 512,
        },
      });
    },
  );

  server.registerTool(
    "generate_pdf",
    {
      description: "Generate a valid PDF for a drawing with sheet-matched MediaBox, rendered geometry/annotations, and CJK support.",
      inputSchema: {
        drawing_id: z.string().min(1),
        paper_size: z.string(),
        scale: z.number().optional(),
        path: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const drawing = session.drawingManager.getDrawing(args.drawing_id);
        if (!drawing) {
          return mcpJson({ success: false, error: `Drawing not found: ${args.drawing_id}` });
        }
        const composite = renderDrawingCompositeSvg(session, drawing, args.scale);
        const sheetSize = args.paper_size || drawing.sheetSize || "A4";
        const scaleLabel = args.scale ?? drawing.views[0]?.scale ?? 1;
        const summaryLines = [
          `Sheet: ${sheetSize} | Scale: ${scaleLabel} | Views: ${drawing.views.length} | Entities: ${composite.renderedEntityCount}`,
          ...(composite.viewSummaries.length > 0
            ? [
                `Layout: ${composite.viewSummaries
                  .map((v) => `${v.viewType}@${v.scale}x`)
                  .join(", ")}`,
              ]
            : []),
          ...(drawing.template ? [`Template: ${drawing.template}`] : []),
        ];
        const pdfBuffer = await buildPdfFromSvg({
          title: drawing.name,
          svg: composite.svg,
          sheetSize,
          summaryLines,
        });
        if (args.path) {
          await writeFile(args.path, pdfBuffer);
        }
        return mcpJson({
          success: true,
          data: {
            pdf_base64: pdfBuffer.toString("base64"),
            byte_length: pdfBuffer.byteLength,
            paper_size: sheetSize,
            path: args.path,
            rendered_views: composite.viewSummaries,
            rendered_entity_count: composite.renderedEntityCount,
            annotation_count: composite.annotationCount,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "generate_svg",
    {
      description: "Generate SVG for visible selected entities or the full visible scene, with optional viewport clipping.",
      inputSchema: {
        entity_ids: z.array(z.string()).optional(),
        viewport: z.string().optional(),
      },
    },
    async (args) => {
      const vpSpec = resolveViewportSpec(session, args.viewport);
      const entities = getVisibleEntities(session, args.entity_ids).filter((e) => {
        // When clipping to a named viewport, hide the viewport frame itself so content isn't obscured
        if (
          args.viewport &&
          e.type === "viewport" &&
          (e.id === args.viewport || e.properties?.name === args.viewport)
        ) {
          return false;
        }
        return true;
      });
      const renderOptions = getSessionRenderOptions(session, {
        viewportBounds: vpSpec.bounds,
        view: vpSpec.viewType,
      });
      const svg = session.renderer.renderSvg(entities, renderOptions);
      return mcpJson({
        success: true,
        data: {
          svg,
          svg_base64: Buffer.from(svg, "utf8").toString("base64"),
          viewport: args.viewport,
          viewport_bounds: vpSpec.bounds,
        },
      });
    },
  );
}
