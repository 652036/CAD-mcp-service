import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_DRAWING_VIEWS } from "../core/DrawingManager.js";
import type { DrawingRecord, DrawingViewRecord, Entity, Entity2D } from "../core/types.js";
import {
  MAX_PREVIEW_DIMENSION,
  MAX_PREVIEW_PIXELS,
  MAX_PREVIEW_PNG_BYTES,
  projectEntityTo2d,
  validatePreviewDimensions,
  type RendererOptions,
} from "../core/Renderer.js";
import type { CadSession } from "../session/index.js";
import { createPointSchema, DEFAULT_LAYER, escapeXml, FONT_FAMILY, getLayerColorMap, toolError } from "../utils/common.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { buildPdfFromSvg } from "../utils/pdfWriter.js";
import { TABLE_RENDER_LIMITS } from "../utils/tableLimits.js";
import { computeBBox, entitiesToSvg, validateAggregateTableRenderBudgets, type BBox } from "./preview/svgPreview.js";
import {
  buildBinaryExportPayload,
  buildTextExportPayload,
  createBinaryExportOptionsSchema,
  createInlineExportOptionsSchema,
} from "./exportPayload.js";
import { mcpJson } from "./mcpJson.js";

export const MAX_COMPOSITE_SVG_BYTES = TABLE_RENDER_LIMITS.maxSvgBytes;

export function assertCompositeSvgByteBudget(
  svgBytes: number,
  maxBytes: number = MAX_COMPOSITE_SVG_BYTES,
): void {
  if (svgBytes > maxBytes) {
    throw new Error(`Composite drawing SVG output exceeds maximum budget (${svgBytes} > ${maxBytes} bytes)`);
  }
}

const VALID_AUX_DIRS = new Set(["top", "bottom", "front", "back", "right", "left", "isometric", "iso", "elevation", "side"]);
const idStr = z.string().min(1);
const optStr = z.string().optional();

const isVisibleEntity = (session: CadSession, e: Entity): boolean =>
  session.sceneGraph.getLayers().get(e.layer ?? DEFAULT_LAYER)?.visible !== false;

const getVisibleEntities = (session: CadSession, entityIds?: string[]): Entity[] => {
  const set = entityIds?.length ? new Set(entityIds) : null;
  return session.sceneGraph.listEntities().filter((e) => (!set || set.has(e.id)) && isVisibleEntity(session, e));
};

function getSessionRenderOptions(session: CadSession, overrides?: Partial<RendererOptions>): RendererOptions {
  const vs = session.parametricEngine.getParameter("visual_style")?.value;
  const std = session.parametricEngine.getParameter("view_standard")?.value;
  return {
    visualStyle: typeof vs === "string" ? vs : undefined,
    viewStandard: typeof std === "string" ? std : undefined,
    layerColors: getLayerColorMap(session.sceneGraph),
    ...overrides,
  };
}

function transformProjected2d(entities: Entity2D[], s: number, [tx, ty]: [number, number]): Entity2D[] {
  return entities.map((e) => {
    const c = e.coords;
    const [cx, cy] = [c[0] * s + tx, c[1] * s + ty];
    let props = e.properties;
    let next: number[];
    if (e.type === "circle") next = [cx, cy, c[2] * s];
    else if (e.type === "arc") next = [cx, cy, c[2] * s, c[3], c[4]];
    else if (e.type === "ellipse") next = [cx, cy, c[2] * s, c[3] * s, c[4] ?? 0];
    else if (e.type === "rectangle") {
      next = [cx, cy, c[2] * s, c[3] * s];
      if (typeof props?.cornerRadius === "number" && props.cornerRadius > 0) props = { ...props, cornerRadius: props.cornerRadius * s };
    } else if (e.type === "text" || e.type === "mtext") {
      next = [cx, cy];
      if (props) {
        const scaled: Record<string, unknown> = { ...props };
        if (typeof props.height === "number") scaled.height = props.height * s;
        if (typeof props.width === "number") scaled.width = props.width * s;
        props = scaled;
      }
    } else {
      next = c.map((val, i) => val * s + (i % 2 === 0 ? tx : ty));
    }
    return { ...e, coords: next, ...(props !== e.properties ? { properties: props } : {}) };
  });
}

function extractClippedInnerSvg(svg: string): string {
  const marker = '<g clip-path="url(#cad-vp-clip)">';
  const gOpen = svg.indexOf(marker);
  if (gOpen >= 0) {
    const gClose = svg.lastIndexOf("</g>");
    if (gClose > gOpen + marker.length) return svg.slice(gOpen + marker.length, gClose).trim();
  }
  const openEnd = svg.indexOf(">");
  const closeStart = svg.lastIndexOf("</svg>");
  return openEnd >= 0 && closeStart > openEnd ? svg.slice(openEnd + 1, closeStart).trim() : "";
}

const padBBox = (b: BBox, pad: number): BBox => ({ minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad });

const mergeBBox = (a: BBox | null, b: BBox | null): BBox | null =>
  !b ? a : !a ? { ...b } : { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };

function resolveViewProjectionSpec(drawing: DrawingRecord, view: DrawingViewRecord) {
  const rawType = (view.viewType ?? "front").trim().toLowerCase();
  const kind = typeof view.options?.viewKind === "string" ? view.options.viewKind.toLowerCase() : undefined;
  const parentId = typeof view.options?.parentViewId === "string" ? view.options.parentViewId : undefined;
  const parentType = parentId ? drawing.views.find((v) => v.id === parentId)?.viewType?.trim().toLowerCase() : undefined;

  if (rawType === "add_section_view" || rawType === "section" || kind === "section" || rawType === "add_detail_view" || rawType === "detail" || kind === "detail") {
    const isSec = rawType.includes("section") || kind === "section";
    const skip = isSec ? ["add_section_view", "section", "add_detail_view", "detail"] : ["add_detail_view", "detail"];
    return { projectionView: parentType && !skip.includes(parentType) ? parentType : "front", displayLabel: isSec ? "SECTION" : "DETAIL" };
  }
  if (rawType === "add_auxiliary_view" || rawType === "auxiliary" || kind === "auxiliary") {
    const dir = typeof view.options?.direction === "string" ? view.options.direction.trim().toLowerCase() : "";
    return { projectionView: VALID_AUX_DIRS.has(dir) ? dir : "isometric", displayLabel: dir ? `AUXILIARY (${dir.toUpperCase()})` : "AUXILIARY" };
  }
  return rawType === "map_layout" ? { projectionView: "top", displayLabel: "MAP LAYOUT" } : { projectionView: rawType, displayLabel: rawType.toUpperCase() };
}

function resolveViewTargetEntities(
  session: CadSession, view: DrawingViewRecord, thisAnn: ReadonlySet<string>, otherAnn: ReadonlySet<string>,
): Entity[] {
  const solidIds = Array.isArray(view.options?.solidIds)
    ? (view.options.solidIds as unknown[]).filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  if (solidIds.length > 0) {
    return [...new Set(solidIds)].map((id) => session.sceneGraph.getEntity(id)).filter((e): e is Entity => Boolean(e && isVisibleEntity(session, e)));
  }
  const optSolidId = typeof view.options?.solidId === "string" && view.options.solidId.trim() ? view.options.solidId.trim() : undefined;
  const targetId = optSolidId ?? view.sourceId;
  if (targetId && targetId !== "scene") {
    const ent = session.sceneGraph.getEntity(targetId);
    return ent && isVisibleEntity(session, ent) ? [ent] : [];
  }
  return session.sceneGraph.listEntities().filter((e) => isVisibleEntity(session, e) && !otherAnn.has(e.id) && !thisAnn.has(e.id));
}

export interface RenderedViewSummary {
  id: string; viewType: string; sourceId: string; scale: number; position: [number, number]; entityCount: number;
}

export function renderDrawingCompositeSvg(
  session: CadSession, drawing: DrawingRecord, sheetScale?: number,
): { svg: string; renderedEntityCount: number; annotationCount: number; viewSummaries: RenderedViewSummary[] } {
  const baseOpts = getSessionRenderOptions(session);
  if (drawing.views.length === 0) {
    const entities = getVisibleEntities(session);
    const svg = session.renderer.renderSvg(entities, baseOpts);
    assertCompositeSvgByteBudget(Buffer.byteLength(svg, "utf8"));
    return { svg, renderedEntityCount: entities.length, annotationCount: drawing.annotations.length, viewSummaries: [] };
  }
  if (drawing.views.length > MAX_DRAWING_VIEWS) {
    throw new Error(`Drawing "${drawing.id}" exceeds maximum view limit (${drawing.views.length} > ${MAX_DRAWING_VIEWS})`);
  }

  const thisAnn = new Set(drawing.annotations);
  const otherAnn = new Set(
    session.drawingManager.listDrawings().filter((d) => d.id !== drawing.id).flatMap((d) => d.annotations).filter((id) => !thisAnn.has(id)),
  );
  const annotationEntities = drawing.annotations.flatMap((id) => {
    const ent = session.sceneGraph.getEntity(id);
    return ent && isVisibleEntity(session, ent) ? projectEntityTo2d(ent, "top", baseOpts.viewStandard) : [];
  });

  const globalMult = typeof sheetScale === "number" && Number.isFinite(sheetScale) && sheetScale > 0 ? sheetScale : 1;
  const usedOrigin = { count: 0, nextX: 0 };
  let totalRendered = 0;

  const prepared = drawing.views.map((view) => {
    const targets = resolveViewTargetEntities(session, view, thisAnn, otherAnn);
    const spec = resolveViewProjectionSpec(drawing, view);
    const raw2d = targets.flatMap((ent) => projectEntityTo2d(ent, spec.projectionView, baseOpts.viewStandard));
    const viewScale = typeof view.scale === "number" && Number.isFinite(view.scale) && view.scale > 0 ? view.scale : 1;
    const effScale = viewScale * globalMult;
    let posX = typeof view.position?.[0] === "number" && Number.isFinite(view.position[0]) ? view.position[0] : 0;
    const posY = typeof view.position?.[1] === "number" && Number.isFinite(view.position[1]) ? view.position[1] : 0;
    const atOrigin = Math.abs(posX) < 1e-9 && Math.abs(posY) < 1e-9;
    if (atOrigin && usedOrigin.count++ > 0) {
      const rb = computeBBox(raw2d);
      posX = usedOrigin.nextX - (rb ? rb.minX * effScale : 0);
    }
    const entities = transformProjected2d(raw2d, effScale, [posX, posY]);
    totalRendered += targets.length;
    const cb = computeBBox(entities) ?? { minX: posX, minY: posY, maxX: posX + 40, maxY: posY + 30 };
    const viewSpan = Math.max(cb.maxX - cb.minX, cb.maxY - cb.minY, 1);
    const vPad = Math.max(4, viewSpan * 0.08);
    const frameBBox = padBBox(cb, vPad);
    if (atOrigin) usedOrigin.nextX = frameBBox.maxX + Math.max(12, vPad * 2.5);
    return {
      view, entities, frameBBox, labelHeight: Math.max(4, Math.min(viewSpan * 0.08, 24)), sourceEntityCount: targets.length,
      label: `${spec.displayLabel} (Scale ${Number(viewScale.toFixed(4))})`,
      effectivePosition: [posX, posY] as [number, number],
    };
  });

  const combined = prepared.reduce<BBox | null>(
    (acc, pv) => mergeBBox(acc, { ...pv.frameBBox, minY: pv.frameBBox.minY - pv.labelHeight * 1.8 }),
    null,
  );
  const globalBBox = mergeBBox(combined, computeBBox(annotationEntities)) ?? { minX: 0, minY: 0, maxX: 100, maxY: 100 };

  const span = Math.max(globalBBox.maxX - globalBBox.minX, globalBBox.maxY - globalBBox.minY, 1);
  const sheetViewport = padBBox(globalBBox, Math.max(4, span * 0.04));
  const [ox, oy, w, h] = [sheetViewport.minX, sheetViewport.minY, sheetViewport.maxX - sheetViewport.minX, sheetViewport.maxY - sheetViewport.minY];
  const yFlip = (y: number): number => h - (y - oy);
  const borderSw = Math.max(0.25, Math.min(span * 0.0022, 12));
  const labelFontSize = Math.max(3.5, Math.min(span * 0.024, 64));
  const dash = `${(borderSw * 6).toFixed(2)} ${(borderSw * 3).toFixed(2)}`;
  const renderInner = (ents: Entity2D[]) => ents.length > 0 ? extractClippedInnerSvg(entitiesToSvg(ents, { ...baseOpts, viewportBounds: sheetViewport })) : "";

  validateAggregateTableRenderBudgets(
    [...prepared.map((pv) => pv.entities), annotationEntities],
    baseOpts,
  );

  const groupParts: string[] = [];
  const viewSummaries: RenderedViewSummary[] = [];
  let compositeGroupBytes = 0;
  for (const pv of prepared) {
    const inner = renderInner(pv.entities);
    const [fx, fyTop, fyBot, fw, fh] = [
      pv.frameBBox.minX, yFlip(pv.frameBBox.maxY), yFlip(pv.frameBBox.minY),
      pv.frameBBox.maxX - pv.frameBBox.minX, pv.frameBBox.maxY - pv.frameBBox.minY,
    ];
    const midX = fx + fw / 2;
    const part = [
      `  <g class="cad-drawing-view" data-view-id="${escapeXml(pv.view.id)}" data-view-type="${escapeXml(pv.view.viewType)}" data-source-id="${escapeXml(pv.view.sourceId)}" data-scale="${pv.view.scale}" data-position="${pv.effectivePosition[0]},${pv.effectivePosition[1]}">`,
      `    <rect class="cad-view-border" x="${fx}" y="${fyTop}" width="${fw}" height="${fh}" fill="none" stroke="#667799" stroke-width="${borderSw}" stroke-dasharray="${dash}"/>`,
      inner ? `    ${inner}` : "",
      pv.entities.length === 0 ? `    <text x="${midX}" y="${fyTop + fh / 2}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${labelFontSize * 0.85}" fill="#888888">No geometry</text>` : "",
      `    <text class="cad-view-label" x="${midX}" y="${fyBot + labelFontSize * 1.15}" text-anchor="middle" font-family="${FONT_FAMILY}" font-size="${labelFontSize}" fill="#223344">${escapeXml(pv.label)}</text>`,
      `  </g>`,
    ].filter(Boolean).join("\n");
    compositeGroupBytes += Buffer.byteLength(part, "utf8") + 1;
    assertCompositeSvgByteBudget(compositeGroupBytes);
    groupParts.push(part);
    viewSummaries.push({ id: pv.view.id, viewType: pv.view.viewType, sourceId: pv.view.sourceId, scale: pv.view.scale, position: pv.effectivePosition, entityCount: pv.sourceEntityCount });
  }

  const annInner = renderInner(annotationEntities);
  if (annInner) {
    const annPart = `  <g class="cad-drawing-annotations" data-count="${annotationEntities.length}">\n    ${annInner}\n  </g>`;
    compositeGroupBytes += Buffer.byteLength(annPart, "utf8") + 1;
    assertCompositeSvgByteBudget(compositeGroupBytes);
    groupParts.push(annPart);
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${ox} 0 ${w} ${h}">\n${groupParts.join("\n")}\n</svg>`;
  assertCompositeSvgByteBudget(Buffer.byteLength(svg, "utf8"));

  return {
    svg,
    renderedEntityCount: totalRendered + annotationEntities.length,
    annotationCount: annotationEntities.length,
    viewSummaries,
  };
}

function computeEntitiesDigest(
  entities: readonly { id: string; type: string; coords?: readonly number[] }[],
): string {
  const hash = createHash("sha256");
  hash.update(String(entities.length));
  hash.update("\n");
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    hash.update(e.id);
    hash.update("\0");
    hash.update(e.type);
    hash.update("\0");
    const coords = e.coords;
    if (coords) {
      hash.update(String(coords.length));
      for (let j = 0; j < coords.length; j++) {
        hash.update(",");
        hash.update(String(coords[j]));
      }
    }
    hash.update("\n");
  }
  return hash.digest("hex");
}

function computeViewProjectionSnapshot(
  session: CadSession, sourceId: string, viewType: string, scale: number, position: [number, number],
  compact: boolean,
  visibleScene?: readonly Entity[],
): Record<string, unknown> {
  const stdVal = session.parametricEngine.getParameter("view_standard")?.value;
  const viewStandard = typeof stdVal === "string" ? stdVal : undefined;
  const entity = sourceId === "scene" ? undefined : session.sceneGraph.getEntity(sourceId);
  const sourceEntities = sourceId === "scene" ? (visibleScene ?? getVisibleEntities(session)) : entity ? [entity] : [];
  const projected = transformProjected2d(sourceEntities.flatMap((e) => projectEntityTo2d(e, viewType, viewStandard)), scale, position);
  return {
    missingSource: sourceId !== "scene" && !entity,
    sourceEntityCount: sourceEntities.length,
    projectedEntityCount: projected.length,
    projectedBounds: computeBBox(projected),
    updatedAt: new Date().toISOString(),
    ...(compact ? {
      sourceDigest: computeEntitiesDigest(sourceEntities),
      projectedDigest: computeEntitiesDigest(projected),
    } : {
      sourceEntityIds: sourceEntities.map((entity) => entity.id),
      sourceCoordsSignature: sourceEntities.map(({ id, type, coords }) => ({ id, type, coords: [...coords] })),
      projectedPreview: projected.map(({ id, type, coords }) => ({ id, type, coords })),
    }),
  };
}

function resolveViewportSpec(session: CadSession, viewportArg?: string): { bounds?: BBox; viewType?: string } {
  if (!viewportArg) return {};
  const vp = session.sceneGraph.listEntities().find((e) => e.type === "viewport" && (e.id === viewportArg || e.properties?.name === viewportArg));
  if (vp && vp.coords.length >= 4) {
    const [x, y, w, h] = vp.coords;
    return { bounds: { minX: x, minY: y, maxX: x + w, maxY: y + h }, viewType: typeof vp.properties?.viewType === "string" ? vp.properties.viewType : undefined };
  }
  const nums = viewportArg.split(",").map((s) => Number(s.trim()));
  if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
    return { bounds: { minX: nums[0], minY: nums[1], maxX: nums[0] + nums[2], maxY: nums[1] + nums[3] } };
  }
  return {};
}

export const DRAWING_TOOL_NAMES = [
  "create_viewport", "set_view_standard", "set_visual_style", "create_drawing",
  "add_view", "add_section_view", "add_detail_view", "add_auxiliary_view",
  "update_drawing_views", "render_preview", "generate_pdf", "generate_svg",
] as const;

export function registerDrawingTools(server: McpServer, session: CadSession): void {
  const reg = <T extends Record<string, z.ZodTypeAny>>(
    name: string, description: string, inputSchema: T,
    run: (args: { [K in keyof T]: z.infer<T[K]> }) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ) => {
    (server.registerTool as Function)(name, { description, inputSchema }, async (args: unknown) => {
      try { return mcpJson((await run(args as { [K in keyof T]: z.infer<T[K]> })) as Parameters<typeof mcpJson>[0]); }
      catch (err) { return toolError(err); }
    });
  };

  const requireDrawing = (drawingId: string): DrawingRecord => {
    const drawing = session.drawingManager.getDrawing(drawingId);
    if (!drawing) throw new Error(`Drawing not found: ${drawingId}`);
    return drawing;
  };

  reg("create_viewport", "Create a viewport entity with optional clipping bounds.", {
    name: z.string().describe("Display name for the viewport."),
    view_type: z.string().describe("Projection view type (e.g. top, front, isometric)."),
    bounds: z.object({
      x: z.number().describe("Lower-left X coordinate in mm."),
      y: z.number().describe("Lower-left Y coordinate in mm."),
      width: z.number().positive().describe("Viewport width in mm."),
      height: z.number().positive().describe("Viewport height in mm."),
    }).optional().describe("Optional clipping bounds in drawing coordinates."),
  }, (a) => ({
    success: true,
    entity_ids: [session.sceneGraph.addEntity({
      type: "viewport",
      coords: a.bounds ? [a.bounds.x, a.bounds.y, a.bounds.width, a.bounds.height] : [0, 0, 100, 100],
      properties: { name: a.name, viewType: a.view_type },
    } as never)],
  }));

  reg("set_view_standard", "Store active drawing projection standard (e.g. first_angle, third_angle, ISO, ANSI) applied during rendering and projection.",
    { view_name: z.string().describe("Projection standard name (e.g. first_angle, third_angle, ISO, ANSI).") },
    (a) => { session.parametricEngine.setParameter("view_standard", a.view_name); return { success: true, data: { view_standard: a.view_name } }; });

  reg("set_visual_style", "Store active visual style (e.g. wireframe, hidden, shaded, conceptual) applied during SVG/PNG rendering.",
    { style: z.string().describe("Visual style name (e.g. wireframe, hidden, shaded, conceptual).") },
    (a) => { session.parametricEngine.setParameter("visual_style", a.style); return { success: true, data: { visual_style: a.style } }; });

  reg("create_drawing", "Create a drawing sheet.", {
    name: z.string().describe("Display name for the new drawing sheet."),
    template: z.string().optional().describe("Optional drawing template name or identifier."),
  },
    (a) => ({ success: true, data: { drawing: session.drawingManager.createDrawing(a.name, a.template) } }));

  const createViewSchema = () => ({
    drawing_id: z.string().min(1).describe("Target drawing sheet ID."),
    solid_id: z.string().optional().describe("Optional 3D solid or entity ID to project in this view."),
    parent_view_id: z.string().optional().describe("Optional parent view ID to derive this projected view from."),
    view_type: z.string().optional().describe("Projection orientation (e.g. front, top, right, isometric)."),
    scale: z.number().positive().optional().describe("Drawing view scale factor (defaults to 1)."),
    position: createPointSchema("View placement origin on the drawing sheet in mm.").optional(),
    cut_line: z.array(createPointSchema("Section cut-line vertex.")).optional().describe("Section cut line points for section views."),
    center: createPointSchema("Detail view center point.").optional(),
    direction: z.string().optional().describe("Projection direction vector or label for auxiliary views."),
    compact_snapshot: z.boolean().optional().describe("Store compact SHA-256 digests instead of full per-entity geometry snapshots (defaults to true; pass false for full per-entity geometry)."),
  });
  const viewSpecs: Array<[string, (a: Record<string, unknown>) => Record<string, unknown>]> = [
    ["add_view", (a) => ({ viewType: a.view_type ?? "front" })],
    ["add_section_view", (a) => ({ cutLine: a.cut_line, viewKind: "section" })],
    ["add_detail_view", (a) => ({ center: a.center, viewKind: "detail" })],
    ["add_auxiliary_view", (a) => ({ direction: a.direction, viewKind: "auxiliary" })],
  ];
  for (const [name, buildOptions] of viewSpecs) {
    reg(name, "Add a view with a projected 2D geometry snapshot. Defaults to compact digests (`compact_snapshot: true`); pass `compact_snapshot: false` to embed full per-entity geometry.", createViewSchema(), (args) => {
      const drawing = requireDrawing(args.drawing_id);
      if (drawing.views.length >= MAX_DRAWING_VIEWS) {
        throw new Error(`Drawing "${drawing.id}" exceeds maximum view limit (${MAX_DRAWING_VIEWS})`);
      }
      let sourceId = "scene";
      if (args.solid_id) {
        if (!session.sceneGraph.getEntity(args.solid_id)) throw new Error(`Solid or entity not found: ${args.solid_id}`);
        sourceId = args.solid_id;
      } else if (args.parent_view_id) {
        const parent = drawing.views.find((v) => v.id === args.parent_view_id);
        if (!parent) throw new Error(`Parent view not found in drawing ${args.drawing_id}: ${args.parent_view_id}`);
        sourceId = parent.sourceId;
      }
      const [viewType, scale, pos] = [args.view_type ?? name, args.scale ?? 1, [args.position?.x ?? 0, args.position?.y ?? 0] as [number, number]];
      const view = session.drawingManager.addView(args.drawing_id, sourceId, viewType, scale, pos, {
        ...buildOptions(args as Record<string, unknown>), parentViewId: args.parent_view_id,
        ...computeViewProjectionSnapshot(session, sourceId, viewType, scale, pos, args.compact_snapshot ?? true),
      });
      return { success: true, data: { view } };
    });
  }

  reg("update_drawing_views", "Recompute drawing views from the current scene. Defaults to compact digests (`compact_snapshot: true`); pass `compact_snapshot: false` to embed full per-entity geometry.", {
    drawing_id: z.string().min(1).describe("Drawing sheet ID whose views will be refreshed."),
    compact_snapshot: z.boolean().optional().describe("Store compact SHA-256 digests instead of full per-entity geometry snapshots (defaults to true; pass false for full per-entity geometry)."),
  }, (args) => {
    const existing = requireDrawing(args.drawing_id);
    const visibleScene = getVisibleEntities(session);
    const prevRev = typeof existing.layoutOptions?.viewRevision === "number" ? existing.layoutOptions.viewRevision : 0;
    const compact = args.compact_snapshot ?? true;
    const drawing = session.drawingManager.refreshDrawingViews(
      args.drawing_id,
      (v) => computeViewProjectionSnapshot(session, v.sourceId, v.viewType, v.scale, v.position, compact, visibleScene),
      {
        viewRevision: prevRev + 1,
        lastSyncedAt: new Date().toISOString(),
        sceneEntityCount: visibleScene.length,
        ...(compact ? { sceneDigest: computeEntitiesDigest(visibleScene) } : { sceneEntityIds: visibleScene.map((e) => e.id) }),
      },
      compact
        ? { view: ["sourceEntityIds", "sourceCoordsSignature", "projectedPreview"], layout: ["sceneEntityIds"] }
        : { view: ["sourceDigest", "projectedDigest"], layout: ["sceneDigest"] },
    );
    return { success: true, data: { drawing } };
  });

  reg("render_preview", "Render current visible scene or selected entities to a PNG/SVG preview using the requested view projection and active visual style. Optional `path` writes the image to disk and returns metadata only by default (pass `include_content: true` to also return `imageBase64`). Inline PNG responses are capped at 8 MiB. Omits raw SVG when PNG rendering succeeds unless `include_svg: true` is passed.",
    {
      entity_ids: z.array(z.string()).optional().describe("Optional subset of entity IDs to render (defaults to all visible entities)."),
      view: z.string().optional().describe('Projection view (e.g. "top", "front", "isometric"; defaults to "isometric").'),
      width: z.number().int().positive().max(MAX_PREVIEW_DIMENSION).optional().describe(`Output image width in pixels (default 512, max ${MAX_PREVIEW_DIMENSION}).`),
      height: z.number().int().positive().max(MAX_PREVIEW_DIMENSION).optional().describe(`Output image height in pixels (default 512, max ${MAX_PREVIEW_DIMENSION}).`),
      include_svg: z.boolean().optional().describe("Include the intermediate raw SVG string alongside the PNG Base64 payload (defaults to false)."),
      path: z.string().min(1).optional().describe("Optional destination file path to write the rendered preview image to disk."),
      ...createBinaryExportOptionsSchema("path"),
    },
    async (args) => {
      const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const [view, width, height] = [args.view ?? "isometric", args.width ?? 512, args.height ?? 512];
      validatePreviewDimensions(width, height);
      if (width > Math.floor(MAX_PREVIEW_PIXELS / height)) {
        throw new Error(`Invalid preview dimensions: ${width}x${height} exceeds maximum pixel count ${MAX_PREVIEW_PIXELS}`);
      }
      const opts = getSessionRenderOptions(session, { view });
      const rendered = await session.renderer.renderImagePreviewBuffer(
        getVisibleEntities(session, args.entity_ids),
        width,
        height,
        { ...opts, includeSvg: args.include_svg },
      );
      const binaryPayload = buildBinaryExportPayload(rendered.buffer, {
        base64Field: "imageBase64",
        byteLengthField: "byte_length",
        pathField: "path",
        path: safePath,
        includeContent: args.include_content,
        maxInlineBytes: MAX_PREVIEW_PNG_BYTES,
      });
      if (safePath) {
        const dir = dirname(safePath);
        if (dir && dir !== ".") await mkdir(dir, { recursive: true });
        await writeFile(safePath, rendered.buffer);
      }
      const shouldIncludeSvg = rendered.svg !== undefined && (args.include_svg === true || (args.include_content ?? !safePath));
      return {
        success: true,
        data: {
          mimeType: rendered.mimeType,
          ...binaryPayload,
          ...(shouldIncludeSvg ? { svg: rendered.svg } : {}),
          view,
          visual_style: opts.visualStyle,
          view_standard: opts.viewStandard,
          width,
          height,
        },
      };
    });

  reg("generate_pdf", "Generate a valid PDF for a drawing with sheet-matched MediaBox, rendered geometry/annotations, and CJK support. Returns metadata only by default when `path` is provided (pass `include_content: true` to also return `pdf_base64`).",
    {
      drawing_id: z.string().min(1).describe("Drawing sheet ID to export as PDF."),
      paper_size: z.string().describe("Target paper size (e.g. A4, A3, A2, A1, A0, Letter)."),
      scale: z.number().optional().describe("Optional override scale factor for drawing views."),
      path: z.string().optional().describe("Optional destination file path to write the PDF file to disk."),
      ...createBinaryExportOptionsSchema("path"),
    },
    async (args) => {
      const safePath = args.path ? await resolveSafeWritePath(args.path) : undefined;
      const drawing = requireDrawing(args.drawing_id);
      const comp = renderDrawingCompositeSvg(session, drawing, args.scale);
      const sheetSize = args.paper_size || drawing.sheetSize || "A4";
      const summaryLines = [
        `Sheet: ${sheetSize} | Scale: ${args.scale ?? drawing.views[0]?.scale ?? 1} | Views: ${drawing.views.length} | Entities: ${comp.renderedEntityCount}`,
        ...(comp.viewSummaries.length > 0 ? [`Layout: ${comp.viewSummaries.map((v) => `${v.viewType}@${v.scale}x`).join(", ")}`] : []),
        ...(drawing.template ? [`Template: ${drawing.template}`] : []),
      ];
      const pdfBuffer = await buildPdfFromSvg({ title: drawing.name, svg: comp.svg, sheetSize, summaryLines });
      const payload = buildBinaryExportPayload(pdfBuffer, {
        base64Field: "pdf_base64",
        byteLengthField: "byte_length",
        pathField: "path",
        path: safePath,
        includeContent: args.include_content,
      });
      if (safePath) {
        await mkdir(dirname(safePath), { recursive: true });
        await writeFile(safePath, pdfBuffer);
      }
      return {
        success: true,
        data: {
          ...payload,
          paper_size: sheetSize,
          rendered_views: comp.viewSummaries,
          rendered_entity_count: comp.renderedEntityCount,
          annotation_count: comp.annotationCount,
        },
      };
    });

  reg("generate_svg", "Generate SVG for visible selected entities or the full visible scene, with optional viewport clipping. Returns UTF-8 by default. Use `encoding` to select \"base64\" or \"both\". Inline responses are capped at 8 MiB; for larger SVGs, use `export_svg` with `path` or filter `entity_ids`.",
    {
      entity_ids: z.array(z.string()).optional().describe("Optional subset of entity IDs to include in the SVG."),
      viewport: z.string().optional().describe("Optional viewport entity ID, viewport name, or clipping rectangle."),
      ...createInlineExportOptionsSchema(),
    },
    (args) => {
      const vpSpec = resolveViewportSpec(session, args.viewport);
      const entities = getVisibleEntities(session, args.entity_ids).filter(
        (e) => !(args.viewport && e.type === "viewport" && (e.id === args.viewport || e.properties?.name === args.viewport)),
      );
      const svg = session.renderer.renderSvg(entities, getSessionRenderOptions(session, { viewportBounds: vpSpec.bounds, view: vpSpec.viewType }));
      return {
        success: true,
        data: {
          ...buildTextExportPayload(svg, {
            textField: "svg",
            base64Field: "svg_base64",
            encoding: args.encoding,
          }),
          viewport: args.viewport,
          viewport_bounds: vpSpec.bounds,
        },
      };
    });
}
