import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DrawingRecord, Entity, ProjectExtent } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { readDrawingTemplate } from "../resources/templates.js";
import { assertLayerUnlocked, capEntityIds, createPointSchema, escapeXml, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { resolveSafeWriteDir, resolveSafeWritePath } from "../utils/pathConfinement.js";
import { assertPdfSvgByteBudget, buildPdfFromSvg, MAX_PDF_SVG_BYTES } from "../utils/pdfWriter.js";
import { computeBBox, type BBox } from "./preview/svgPreview.js";
import { mcpJson } from "./mcpJson.js";

const reqId = (desc: string) => z.string().min(1).describe(desc);
const optStr = (desc: string) => z.string().optional().describe(desc);
const SAFE_TEMPLATE_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/;
const MAX_GRID_LINES_PER_AXIS = 200;
const MAX_TOTAL_GRID_LINES = 400;
export const MAX_BATCH_DRAWINGS = 50;
export const MAX_BATCH_PDF_SVG_BYTES = 32 * 1024 * 1024;
export const BATCH_DRAWING_LIMITS = Object.freeze({
  maxDrawings: MAX_BATCH_DRAWINGS,
  maxPdfSvgBytesPerDrawing: MAX_PDF_SVG_BYTES,
  maxBatchPdfSvgBytes: MAX_BATCH_PDF_SVG_BYTES,
});

function assertDrawingExists(session: CadSession, drawingId: string): DrawingRecord {
  const drawing = session.drawingManager.getDrawing(drawingId);
  if (!drawing) throw new Error(`Drawing not found: ${drawingId}`);
  return drawing;
}

const resolveMapLayer = (layer?: string): string => (layer && layer !== "" ? layer : "map_layout");

function ensureLayer(session: CadSession, layer?: string): string {
  const name = assertLayerUnlocked(session.sceneGraph, resolveMapLayer(layer));
  if (!session.sceneGraph.getLayers().has(name)) {
    session.sceneGraph.createLayer(name, { color: "#666666" });
  }
  return name;
}

function normalizeAndValidateTemplateName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) throw new Error("Template name must be a non-empty string");
  if (trimmed.includes("..") || /[/\\\0:]/.test(trimmed)) {
    throw new Error(`Invalid template name "${rawName}": path traversal and directory separators are not allowed`);
  }
  const normalized = trimmed.endsWith(".json") ? trimmed : `${trimmed}.json`;
  if (!SAFE_TEMPLATE_FILENAME.test(normalized)) {
    throw new Error(`Invalid template name "${rawName}": must be a valid .json template filename`);
  }
  return normalized;
}

function buildUniqueDrawingFilename(
  drawingName: string, drawingId: string, index: number, ext: string, usedNames: Set<string>,
): string {
  const base = drawingName.trim().replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "") || "drawing";
  const shortId = drawingId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || String(index + 1);
  let candidate = `${base}_${index + 1}_${shortId}.${ext}`;
  let suffix = 1;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${base}_${index + 1}_${shortId}_${suffix++}.${ext}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

const normalizeExtent = (ext: ProjectExtent): ProjectExtent => ({
  minX: Math.min(ext.minX, ext.maxX), minY: Math.min(ext.minY, ext.maxY),
  maxX: Math.max(ext.minX, ext.maxX), maxY: Math.max(ext.minY, ext.maxY),
});

function extractViewExtent(drawing: DrawingRecord): ProjectExtent | undefined {
  for (const view of drawing.views) {
    const ext = view.options?.extent as Partial<ProjectExtent> | undefined;
    if (ext && [ext.minX, ext.minY, ext.maxX, ext.maxY].every((v): v is number => typeof v === "number" && Number.isFinite(v))) {
      return normalizeExtent(ext as ProjectExtent);
    }
  }
  return undefined;
}

const bboxesIntersect = (a: ProjectExtent, b: ProjectExtent): boolean =>
  a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;

interface BatchSelectionContext {
  visibleEntities: Entity[];
  annotationsByDrawing: Map<string, Set<string>>;
  allAnnotations: Set<string>;
  entityBBoxes: Map<string, BBox | null>;
  totalPdfSvgBytes: number;
}

function buildBatchSelectionContext(
  session: CadSession,
  allDrawings: readonly DrawingRecord[],
): BatchSelectionContext {
  const layers = session.sceneGraph.getLayers();
  const visibleEntities = session.sceneGraph.listEntities().filter(
    (entity) => !(entity.layer && layers.get(entity.layer)?.visible === false),
  );
  const annotationsByDrawing = new Map<string, Set<string>>();
  const allAnnotations = new Set<string>();
  for (const d of allDrawings) {
    const annSet = new Set(d.annotations);
    annotationsByDrawing.set(d.id, annSet);
    for (const id of d.annotations) allAnnotations.add(id);
  }
  return { visibleEntities, annotationsByDrawing, allAnnotations, entityBBoxes: new Map(), totalPdfSvgBytes: 0 };
}

function selectEntitiesForDrawing(
  drawing: DrawingRecord,
  batchContext: BatchSelectionContext,
): Entity[] {
  const hasSceneView = drawing.views.length === 0 || drawing.views.some((v) => v.sourceId === "scene");
  const explicitSources = hasSceneView ? null : new Set(drawing.views.map((v) => v.sourceId));
  const viewExtent = extractViewExtent(drawing);
  const drawingAnnotations = batchContext.annotationsByDrawing.get(drawing.id);

  return batchContext.visibleEntities.filter((entity) => {
    if (drawingAnnotations?.has(entity.id)) return true;
    if (batchContext.allAnnotations.has(entity.id)) return false;
    if (explicitSources) return explicitSources.has(entity.id);
    if (viewExtent && is2dEntity(entity)) {
      let box = batchContext.entityBBoxes.get(entity.id);
      if (box === undefined) {
        box = computeBBox([entity]);
        batchContext.entityBBoxes.set(entity.id, box);
      }
      if (box && !bboxesIntersect(box, viewExtent)) return false;
    }
    return true;
  });
}

function renderDrawingContentSvg(
  session: CadSession,
  drawing: DrawingRecord,
  batchContext: BatchSelectionContext,
): string {
  return session.renderer.renderSvg(selectEntitiesForDrawing(drawing, batchContext));
}

function renderDrawingSummarySvg(
  session: CadSession,
  drawing: DrawingRecord,
  batchContext: BatchSelectionContext,
): string {
  const svg = renderDrawingContentSvg(session, drawing, batchContext);
  const summary = [
    `Drawing: ${drawing.name}`, `Template: ${drawing.template ?? "none"}`,
    `Sheet: ${drawing.sheetSize ?? "unspecified"}`, `Views: ${drawing.views.length}`,
    `Annotations: ${drawing.annotations.length}`,
  ].join(" | ");
  const vb = /viewBox="([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)"/.exec(svg);
  const [ox, oy, w, h] = vb ? [Number(vb[1]), Number(vb[2]), Number(vb[3]), Number(vb[4])] : [0, 0, 100, 100];
  const fontSize = Math.max(1, Math.min(w, h) * 0.03);
  const summaryText = `<text x="${ox + Math.max(1, w * 0.015)}" y="${oy + fontSize * 1.3}" font-size="${fontSize}" fill="#444">${escapeXml(summary)}</text>`;
  const closeIdx = svg.lastIndexOf("</svg>");
  return closeIdx === -1 ? svg : svg.slice(0, closeIdx) + summaryText + svg.slice(closeIdx);
}

const formatGridTick = (v: number): string =>
  Math.abs(v - Math.round(v)) < 1e-6 ? String(Math.round(v)) : Number(v.toFixed(4)).toString();

export const MAP_DRAWING_TOOL_NAMES = [
  "create_map_layout", "apply_thesis_template", "add_north_arrow", "add_scale_bar",
  "add_legend", "add_coordinate_grid", "batch_generate_svg", "batch_generate_pdf",
] as const;

export function registerMapDrawingTools(server: McpServer, session: CadSession): void {
  const reg = <T extends Record<string, z.ZodTypeAny>>(
    name: string, description: string, inputSchema: T,
    run: (args: { [K in keyof T]: z.infer<T[K]> }) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ) => {
    (server.registerTool as Function)(name, { description, inputSchema }, async (args: unknown) => {
      try { return mcpJson((await run(args as { [K in keyof T]: z.infer<T[K]> })) as Parameters<typeof mcpJson>[0]); }
      catch (err) { return toolError(err); }
    });
  };

  const attachAnnotations = (drawingId: string, ids: string[], data?: Record<string, unknown>) => {
    session.drawingManager.addAnnotations(drawingId, ids);
    return { success: true, ...capEntityIds(ids), ...(data ? { data } : {}) };
  };

  reg(
    "create_map_layout",
    "Create a map-oriented drawing layout using current project extent and drawing scale metadata.",
    {
      name: reqId("Name for the new map layout drawing."),
      sheet_size: z.string().default("A3").describe('Paper sheet size identifier (default "A3").'),
      template: optStr('Optional drawing template name (default "resource-map").'),
      margin: z.number().positive().optional().describe("Viewport margin in millimetres (default 20)."),
    },
    (args) => {
      const drawing = session.drawingManager.createDrawing(args.name, args.template ?? "resource-map");
      session.drawingManager.setSheetSize(drawing.id, args.sheet_size);
      const georef = session.sceneGraph.getGeoReference();
      const m = args.margin ?? 20;
      const viewport = session.drawingManager.addView(
        drawing.id, "scene", "map_layout", georef.drawingScale ?? 1, [m, m],
        { extent: georef.extent, crs: georef.crs, margin: m },
      );
      return { success: true, data: { drawing: session.drawingManager.getDrawing(drawing.id)!, viewport, georef } };
    },
  );

  reg(
    "apply_thesis_template",
    "Apply a stored thesis/map template to an existing drawing and persist layout/export metadata.",
    {
      drawing_id: reqId("Target drawing ID."),
      template_name: reqId("Stored template filename (with or without .json suffix)."),
      title: optStr("Optional figure title metadata."),
      figure_no: optStr("Optional figure number metadata."),
    },
    async (args) => {
      assertDrawingExists(session, args.drawing_id);
      const normalized = normalizeAndValidateTemplateName(args.template_name);
      const template = await readDrawingTemplate(normalized);
      session.drawingManager.setTemplate(args.drawing_id, normalized);
      if (typeof template.paperSize === "string" && template.paperSize.trim() !== "") {
        session.drawingManager.setSheetSize(args.drawing_id, template.paperSize.trim());
      }
      session.drawingManager.setLayoutOptions(args.drawing_id, { template, title: args.title, figureNo: args.figure_no });
      session.drawingManager.setExportOptions(args.drawing_id, { preferredFormat: "svg", templateName: normalized });
      return { success: true, data: { drawing: session.drawingManager.getDrawing(args.drawing_id)!, template } };
    },
  );

  reg(
    "add_north_arrow", "Add a north arrow symbol annotation for a map drawing.",
    {
      drawing_id: reqId("Target drawing ID."),
      position: createPointSchema("2D insertion point ({x, y}) for the north arrow."),
      size: z.number().positive().optional().describe("North arrow symbol size in millimetres (default 10)."),
      layer: optStr('Optional target layer name (default "map_layout").'),
    },
    (args) => {
      assertDrawingExists(session, args.drawing_id);
      const layer = ensureLayer(session, args.layer);
      const size = args.size ?? 10;
      const symbolId = session.sceneGraph.addEntity({
        type: "symbol", coords: [args.position.x, args.position.y, size], layer, properties: { kind: "north_arrow", size },
      });
      const textId = session.sceneGraph.addEntity({
        type: "text", coords: [args.position.x, args.position.y + size + 3], layer, properties: { content: "N", kind: "north_arrow_label" },
      });
      return attachAnnotations(args.drawing_id, [symbolId, textId]);
    },
  );

  reg(
    "add_scale_bar", "Add a simple scale bar annotation to a map drawing.",
    {
      drawing_id: reqId("Target drawing ID."),
      position: createPointSchema("2D origin point ({x, y}) of the scale bar."),
      segment_length: z.number().positive().describe("Length of each scale bar segment."),
      segments: z.number().int().positive().max(12).optional().describe("Number of scale bar segments (1–12, default 4)."),
      label: optStr("Optional custom scale bar label."),
      layer: optStr('Optional target layer name (default "map_layout").'),
    },
    (args) => {
      assertDrawingExists(session, args.drawing_id);
      const layer = ensureLayer(session, args.layer);
      const segments = args.segments ?? 4;
      const ids = Array.from({ length: segments }, (_, i) => {
        const x0 = args.position.x + i * args.segment_length;
        return session.sceneGraph.createLine([x0, args.position.y, x0 + args.segment_length, args.position.y], {
          layer, properties: { kind: "scale_bar_segment", segmentIndex: i },
        });
      });
      ids.push(session.sceneGraph.addEntity({
        type: "text", coords: [args.position.x, args.position.y - 4], layer,
        properties: { kind: "scale_bar_label", content: args.label ?? `${segments * args.segment_length} units` },
      }));
      return attachAnnotations(args.drawing_id, ids);
    },
  );

  reg(
    "add_legend", "Add a simple map legend annotation listing domain layers or categories.",
    {
      drawing_id: reqId("Target drawing ID."),
      position: createPointSchema("2D insertion point ({x, y}) for the legend."),
      title: optStr('Optional legend title (default "Legend").'),
      items: z.array(z.string()).min(1).describe("List of legend entry labels."),
      layer: optStr('Optional target layer name (default "map_layout").'),
    },
    (args) => {
      assertDrawingExists(session, args.drawing_id);
      const layer = ensureLayer(session, args.layer);
      const id = session.sceneGraph.addEntity({
        type: "mtext", coords: [args.position.x, args.position.y], layer,
        properties: { kind: "legend", content: [args.title ?? "Legend", ...args.items].join("\n"), items: args.items },
      });
      return attachAnnotations(args.drawing_id, [id]);
    },
  );

  reg(
    "add_coordinate_grid", "Add a coordinate grid using the provided extent and spacing.",
    {
      drawing_id: reqId("Target drawing ID."),
      extent: z.object({
        minX: z.number().describe("Minimum X bound of the grid extent."),
        minY: z.number().describe("Minimum Y bound of the grid extent."),
        maxX: z.number().describe("Maximum X bound of the grid extent."),
        maxY: z.number().describe("Maximum Y bound of the grid extent."),
      }).optional().describe("Optional grid extent ({minX, minY, maxX, maxY}); defaults to project map extent."),
      spacing: z.number().positive().describe("Grid line spacing along X and Y."),
      layer: optStr('Optional target layer name (default "map_layout").'),
    },
    (args) => {
      assertDrawingExists(session, args.drawing_id);
      assertLayerUnlocked(session.sceneGraph, resolveMapLayer(args.layer));
      const raw = args.extent ?? session.sceneGraph.getGeoReference().extent;
      if (!raw) return { success: false, error: "An extent is required to generate a coordinate grid" };
      const extent = normalizeExtent(raw);
      const xCount = Math.floor((extent.maxX - extent.minX) / args.spacing + 1e-9) + 1;
      const yCount = Math.floor((extent.maxY - extent.minY) / args.spacing + 1e-9) + 1;
      if (xCount > MAX_GRID_LINES_PER_AXIS || yCount > MAX_GRID_LINES_PER_AXIS || xCount + yCount > MAX_TOTAL_GRID_LINES) {
        throw new Error(`Coordinate grid exceeds maximum line limit (${xCount} x-lines + ${yCount} y-lines > ${MAX_TOTAL_GRID_LINES}); increase spacing.`);
      }
      const layer = ensureLayer(session, args.layer);
      const lineIds: string[] = [];
      const labelIds: string[] = [];
      const offset = Math.max(args.spacing * 0.12, 1);
      for (const [axis, count, start] of [["x", xCount, extent.minX], ["y", yCount, extent.minY]] as const) {
        for (let i = 0; i < count; i++) {
          const val = start + i * args.spacing;
          const lc: [number, number, number, number] = axis === "x"
            ? [val, extent.minY, val, extent.maxY]
            : [extent.minX, val, extent.maxX, val];
          const tc: [number, number] = axis === "x" ? [val, extent.minY - offset] : [extent.minX - offset, val];
          lineIds.push(session.sceneGraph.createLine(lc, { layer, properties: { kind: "coordinate_grid", axis, value: val } }));
          labelIds.push(session.sceneGraph.addEntity({
            type: "text", coords: tc, layer,
            properties: { kind: "coordinate_grid_label", axis, value: val, content: formatGridTick(val) },
          }));
        }
      }
      const ids = [...lineIds, ...labelIds];
      return attachAnnotations(args.drawing_id, ids, { count: ids.length, line_count: lineIds.length, label_count: labelIds.length, extent });
    },
  );

  const regBatch = (
    name: "batch_generate_svg" | "batch_generate_pdf", ext: "svg" | "pdf",
    renderFile: (drawing: DrawingRecord, batchContext: BatchSelectionContext) => Promise<string | Buffer>,
  ) => reg(
    name, `Generate ${ext.toUpperCase()} files for one or more drawings and write them into an output directory.`,
    {
      drawing_ids: z.array(z.string()).min(1).max(MAX_BATCH_DRAWINGS).describe(`Drawing IDs to export (1–${MAX_BATCH_DRAWINGS}).`),
      output_dir: reqId("Output directory path where generated files will be written."),
    },
    async (args) => {
      if (args.drawing_ids.length > MAX_BATCH_DRAWINGS) {
        throw new Error(`Batch export exceeds maximum drawing limit (${args.drawing_ids.length} > ${MAX_BATCH_DRAWINGS}); split into smaller batches.`);
      }
      const seenDrawingIds = new Set<string>();
      for (const id of args.drawing_ids) {
        if (seenDrawingIds.has(id)) {
          throw new Error(`Duplicate drawing_ids are not permitted in ${name}: "${id}"`);
        }
        seenDrawingIds.add(id);
      }
      const safeOutputDir = await resolveSafeWriteDir(args.output_dir);
      const allDrawings = session.drawingManager.listDrawings();
      const drawingsById = new Map(allDrawings.map((d) => [d.id, d]));
      const drawings = args.drawing_ids.map((id) => {
        const drawing = drawingsById.get(id);
        if (!drawing) throw new Error(`Drawing not found: ${id}`);
        return drawing;
      });
      const batchContext = buildBatchSelectionContext(session, allDrawings);
      await mkdir(safeOutputDir, { recursive: true });
      const usedNames = new Set<string>();
      const jobs = await Promise.all(drawings.map((drawing, i) => {
        const rawFilePath = path.join(safeOutputDir, buildUniqueDrawingFilename(drawing.name, drawing.id, i, ext, usedNames));
        return resolveSafeWritePath(rawFilePath).then((filePath) => ({ drawing, filePath }));
      }));
      const files = jobs.map((job) => job.filePath);
      const workerCount = Math.min(jobs.length, Math.max(1, Math.min(os.availableParallelism(), 4)));
      let nextIndex = 0;
      let hasError = false;
      let firstError: unknown;
      const worker = async () => {
        while (!hasError) {
          const index = nextIndex++;
          if (index >= jobs.length) return;
          const job = jobs[index];
          try {
            const payload = await renderFile(job.drawing, batchContext);
            if (hasError) return;
            await (typeof payload === "string" ? writeFile(job.filePath, payload, "utf8") : writeFile(job.filePath, payload));
          } catch (err) {
            if (!hasError) {
              hasError = true;
              firstError = err;
            }
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (hasError) throw firstError;
      return { success: true, data: { files, count: files.length } };
    },
  );

  regBatch("batch_generate_svg", "svg", async (drawing, batchContext) => renderDrawingSummarySvg(session, drawing, batchContext));
  regBatch("batch_generate_pdf", "pdf", async (drawing, batchContext) => {
    const svg = renderDrawingContentSvg(session, drawing, batchContext);
    const svgBytes = assertPdfSvgByteBudget(svg, MAX_PDF_SVG_BYTES, `drawing "${drawing.name}" SVG`);
    const nextTotalBytes = batchContext.totalPdfSvgBytes + svgBytes;
    if (nextTotalBytes > MAX_BATCH_PDF_SVG_BYTES) {
      throw new Error(
        `Batch PDF export aborted: aggregate SVG size (${nextTotalBytes} bytes) exceeds maximum batch budget (${MAX_BATCH_PDF_SVG_BYTES} bytes).`,
      );
    }
    batchContext.totalPdfSvgBytes = nextTotalBytes;
    return buildPdfFromSvg({
      title: drawing.name,
      svg,
      sheetSize: drawing.sheetSize,
      summaryLines: [
        `Template: ${drawing.template ?? "none"}`, `Sheet: ${drawing.sheetSize ?? "unspecified"}`,
        `Views: ${drawing.views.length}`, `Annotations: ${drawing.annotations.length}`,
      ],
    });
  });
}
