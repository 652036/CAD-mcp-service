import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DrawingRecord, Entity, ProjectExtent } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { readDrawingTemplate } from "../resources/templates.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { buildPdfFromSvg } from "../utils/pdfWriter.js";
import { mcpJson } from "./mcpJson.js";

const pointSchema = z.object({ x: z.number(), y: z.number() });
const SAFE_TEMPLATE_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/;
const MAX_GRID_LINES_PER_AXIS = 200;
const MAX_TOTAL_GRID_LINES = 400;

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function assertDrawingExists(session: CadSession, drawingId: string): DrawingRecord {
  const drawing = session.drawingManager.getDrawing(drawingId);
  if (!drawing) {
    throw new Error(`Drawing not found: ${drawingId}`);
  }
  return drawing;
}

function assertLayerUnlocked(session: CadSession, layer?: string): string {
  const name = layer && layer !== "" ? layer : "map_layout";
  const existing = session.sceneGraph.getLayers().get(name);
  if (existing?.locked) {
    throw new Error(`Layer "${name}" is locked`);
  }
  return name;
}

function ensureLayer(session: CadSession, layer?: string): string {
  const name = assertLayerUnlocked(session, layer);
  if (!session.sceneGraph.getLayers().has(name)) {
    session.sceneGraph.createLayer(name, { color: "#666666" });
  }
  return name;
}

function normalizeAndValidateTemplateName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new Error("Template name must be a non-empty string");
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes(":")
  ) {
    throw new Error(
      `Invalid template name "${rawName}": path traversal and directory separators are not allowed`,
    );
  }
  const normalized = trimmed.endsWith(".json") ? trimmed : `${trimmed}.json`;
  if (!SAFE_TEMPLATE_FILENAME.test(normalized)) {
    throw new Error(
      `Invalid template name "${rawName}": must be a valid .json template filename`,
    );
  }
  return normalized;
}

function sanitizeDrawingName(name: string): string {
  return name
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function buildUniqueDrawingFilename(
  drawingName: string,
  drawingId: string,
  index: number,
  ext: string,
  usedNames: Set<string>,
): string {
  const base = sanitizeDrawingName(drawingName) || "drawing";
  const shortId =
    drawingId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || String(index + 1);
  let candidate = `${base}_${index + 1}_${shortId}.${ext}`;
  let suffix = 1;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${base}_${index + 1}_${shortId}_${suffix++}.${ext}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function extractViewExtent(drawing: DrawingRecord): ProjectExtent | undefined {
  for (const view of drawing.views) {
    const ext = view.options?.extent as Partial<ProjectExtent> | undefined;
    if (
      ext &&
      typeof ext.minX === "number" &&
      typeof ext.minY === "number" &&
      typeof ext.maxX === "number" &&
      typeof ext.maxY === "number" &&
      Number.isFinite(ext.minX) &&
      Number.isFinite(ext.minY) &&
      Number.isFinite(ext.maxX) &&
      Number.isFinite(ext.maxY)
    ) {
      return {
        minX: Math.min(ext.minX, ext.maxX),
        minY: Math.min(ext.minY, ext.maxY),
        maxX: Math.max(ext.minX, ext.maxX),
        maxY: Math.max(ext.minY, ext.maxY),
      };
    }
  }
  return undefined;
}

function entity2dBBox(entity: Entity): ProjectExtent | null {
  if (!is2dEntity(entity) || entity.coords.length < 2) {
    return null;
  }
  const c = entity.coords;
  switch (entity.type) {
    case "circle": {
      const [cx, cy, r = 0] = c;
      return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
    }
    case "arc": {
      const [cx, cy, r = 0] = c;
      return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
    }
    case "ellipse": {
      const [cx, cy, rx = 0, ry = 0] = c;
      const r = Math.max(Math.abs(rx), Math.abs(ry));
      return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
    }
    case "rectangle": {
      const [x, y, w = 0, h = 0] = c;
      return {
        minX: Math.min(x, x + w),
        minY: Math.min(y, y + h),
        maxX: Math.max(x, x + w),
        maxY: Math.max(y, y + h),
      };
    }
    case "point":
    case "text":
    case "mtext":
    case "symbol": {
      const [x, y] = c;
      return { minX: x, minY: y, maxX: x, maxY: y };
    }
    default: {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i + 1 < c.length; i += 2) {
        if (c[i] < minX) minX = c[i];
        if (c[i] > maxX) maxX = c[i];
        if (c[i + 1] < minY) minY = c[i + 1];
        if (c[i + 1] > maxY) maxY = c[i + 1];
      }
      if (!Number.isFinite(minX)) return null;
      return { minX, minY, maxX, maxY };
    }
  }
}

function bboxesIntersect(a: ProjectExtent, b: ProjectExtent): boolean {
  return (
    a.maxX >= b.minX &&
    a.minX <= b.maxX &&
    a.maxY >= b.minY &&
    a.minY <= b.maxY
  );
}

function selectEntitiesForDrawing(
  session: CadSession,
  drawing: DrawingRecord,
): Entity[] {
  const hiddenLayers = new Set<string>();
  for (const [name, layer] of session.sceneGraph.getLayers()) {
    if (!layer.visible) {
      hiddenLayers.add(name);
    }
  }

  const thisAnnotations = new Set(drawing.annotations);
  const otherAnnotations = new Set<string>();
  for (const other of session.drawingManager.listDrawings()) {
    if (other.id === drawing.id) continue;
    for (const annId of other.annotations) {
      if (!thisAnnotations.has(annId)) {
        otherAnnotations.add(annId);
      }
    }
  }

  const hasSceneView =
    drawing.views.length === 0 ||
    drawing.views.some((v) => v.sourceId === "scene");
  const explicitSources = hasSceneView
    ? null
    : new Set(drawing.views.map((v) => v.sourceId));
  const viewExtent = extractViewExtent(drawing);

  return session.sceneGraph.listEntities().filter((entity) => {
    if (entity.layer && hiddenLayers.has(entity.layer)) {
      return false;
    }
    if (thisAnnotations.has(entity.id)) {
      return true;
    }
    if (otherAnnotations.has(entity.id)) {
      return false;
    }
    if (explicitSources) {
      return explicitSources.has(entity.id);
    }
    if (viewExtent) {
      const box = entity2dBBox(entity);
      if (box && !bboxesIntersect(box, viewExtent)) {
        return false;
      }
    }
    return true;
  });
}

function renderDrawingContentSvg(
  session: CadSession,
  drawingId: string,
): { drawing: DrawingRecord; svg: string } {
  const drawing = assertDrawingExists(session, drawingId);
  const entities = selectEntitiesForDrawing(session, drawing);
  const svg = session.renderer.renderSvg(entities);
  return { drawing, svg };
}

function renderDrawingSummarySvg(
  session: CadSession,
  drawingId: string,
): string {
  const { drawing, svg } = renderDrawingContentSvg(session, drawingId);
  const summary = [
    `Drawing: ${drawing.name}`,
    `Template: ${drawing.template ?? "none"}`,
    `Sheet: ${drawing.sheetSize ?? "unspecified"}`,
    `Views: ${drawing.views.length}`,
    `Annotations: ${drawing.annotations.length}`,
  ].join(" | ");

  // Position summary text safely inside the rendered SVG's viewBox
  const vbMatch =
    /viewBox="([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)\s+([+-]?[\d.eE+-]+)"/.exec(
      svg,
    );
  const ox = vbMatch ? Number(vbMatch[1]) : 0;
  const oy = vbMatch ? Number(vbMatch[2]) : 0;
  const w = vbMatch ? Number(vbMatch[3]) : 100;
  const h = vbMatch ? Number(vbMatch[4]) : 100;

  const fontSize = Math.max(1, Math.min(w, h) * 0.03);
  const textX = ox + Math.max(1, w * 0.015);
  const textY = oy + fontSize * 1.3;

  return svg.replace(
    "</svg>",
    `<text x="${textX}" y="${textY}" font-size="${fontSize}" fill="#444">${escapeXml(summary)}</text></svg>`,
  );
}

function formatGridTick(value: number): string {
  if (Math.abs(value - Math.round(value)) < 1e-6) {
    return String(Math.round(value));
  }
  return Number(value.toFixed(4)).toString();
}

export const MAP_DRAWING_TOOL_NAMES = [
  "create_map_layout",
  "apply_thesis_template",
  "add_north_arrow",
  "add_scale_bar",
  "add_legend",
  "add_coordinate_grid",
  "batch_generate_svg",
  "batch_generate_pdf",
] as const;

export function registerMapDrawingTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "create_map_layout",
    {
      description:
        "Create a map-oriented drawing layout using current project extent and drawing scale metadata.",
      inputSchema: {
        name: z.string().min(1),
        sheet_size: z.string().default("A3"),
        template: z.string().optional(),
        margin: z.number().positive().optional(),
      },
    },
    async (args) => {
      try {
        const drawing = session.drawingManager.createDrawing(
          args.name,
          args.template ?? "resource-map",
        );
        session.drawingManager.setSheetSize(drawing.id, args.sheet_size);
        const georef = session.sceneGraph.getGeoReference();
        const viewport = session.drawingManager.addView(
          drawing.id,
          "scene",
          "map_layout",
          georef.drawingScale ?? 1,
          [args.margin ?? 20, args.margin ?? 20],
          {
            extent: georef.extent,
            crs: georef.crs,
            margin: args.margin ?? 20,
          },
        );
        const latestDrawing = session.drawingManager.getDrawing(drawing.id)!;
        return mcpJson({
          success: true,
          data: {
            drawing: latestDrawing,
            viewport,
            georef,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "apply_thesis_template",
    {
      description:
        "Apply a stored thesis/map template to an existing drawing and persist layout/export metadata.",
      inputSchema: {
        drawing_id: z.string().min(1),
        template_name: z.string().min(1),
        title: z.string().optional(),
        figure_no: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertDrawingExists(session, args.drawing_id);
        const normalizedTemplateName = normalizeAndValidateTemplateName(
          args.template_name,
        );
        const template = await readDrawingTemplate(normalizedTemplateName);
        session.drawingManager.setTemplate(args.drawing_id, normalizedTemplateName);
        if (
          typeof template.paperSize === "string" &&
          template.paperSize.trim() !== ""
        ) {
          session.drawingManager.setSheetSize(
            args.drawing_id,
            template.paperSize.trim(),
          );
        }
        session.drawingManager.setLayoutOptions(args.drawing_id, {
          template,
          title: args.title,
          figureNo: args.figure_no,
        });
        session.drawingManager.setExportOptions(args.drawing_id, {
          preferredFormat: "svg",
          templateName: normalizedTemplateName,
        });
        const drawing = session.drawingManager.getDrawing(args.drawing_id)!;
        return mcpJson({ success: true, data: { drawing, template } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "add_north_arrow",
    {
      description: "Add a north arrow symbol annotation for a map drawing.",
      inputSchema: {
        drawing_id: z.string().min(1),
        position: pointSchema,
        size: z.number().positive().optional(),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertDrawingExists(session, args.drawing_id);
        const layer = ensureLayer(session, args.layer);
        const size = args.size ?? 10;
        const symbolId = session.sceneGraph.addEntity({
          type: "symbol",
          coords: [args.position.x, args.position.y, size],
          layer,
          properties: { kind: "north_arrow", size },
        });
        const textId = session.sceneGraph.addEntity({
          type: "text",
          coords: [args.position.x, args.position.y + size + 3],
          layer,
          properties: { content: "N", kind: "north_arrow_label" },
        });
        session.drawingManager.addAnnotation(args.drawing_id, symbolId);
        session.drawingManager.addAnnotation(args.drawing_id, textId);
        return mcpJson({ success: true, entity_ids: [symbolId, textId] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "add_scale_bar",
    {
      description: "Add a simple scale bar annotation to a map drawing.",
      inputSchema: {
        drawing_id: z.string().min(1),
        position: pointSchema,
        segment_length: z.number().positive(),
        segments: z.number().int().positive().max(12).optional(),
        label: z.string().optional(),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertDrawingExists(session, args.drawing_id);
        const layer = ensureLayer(session, args.layer);
        const segments = args.segments ?? 4;
        const ids: string[] = [];
        for (let i = 0; i < segments; i++) {
          const x0 = args.position.x + i * args.segment_length;
          const x1 = x0 + args.segment_length;
          ids.push(
            session.sceneGraph.createLine([x0, args.position.y, x1, args.position.y], {
              layer,
              properties: { kind: "scale_bar_segment", segmentIndex: i },
            }),
          );
        }
        const labelId = session.sceneGraph.addEntity({
          type: "text",
          coords: [args.position.x, args.position.y - 4],
          layer,
          properties: {
            kind: "scale_bar_label",
            content:
              args.label ??
              `${segments * args.segment_length} units`,
          },
        });
        ids.push(labelId);
        ids.forEach((id) => session.drawingManager.addAnnotation(args.drawing_id, id));
        return mcpJson({ success: true, entity_ids: ids });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "add_legend",
    {
      description: "Add a simple map legend annotation listing domain layers or categories.",
      inputSchema: {
        drawing_id: z.string().min(1),
        position: pointSchema,
        title: z.string().optional(),
        items: z.array(z.string()).min(1),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertDrawingExists(session, args.drawing_id);
        const layer = ensureLayer(session, args.layer);
        const id = session.sceneGraph.addEntity({
          type: "mtext",
          coords: [args.position.x, args.position.y],
          layer,
          properties: {
            kind: "legend",
            content: [args.title ?? "Legend", ...args.items].join("\n"),
            items: args.items,
          },
        });
        session.drawingManager.addAnnotation(args.drawing_id, id);
        return mcpJson({ success: true, entity_ids: [id] });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "add_coordinate_grid",
    {
      description: "Add a coordinate grid using the provided extent and spacing.",
      inputSchema: {
        drawing_id: z.string().min(1),
        extent: z
          .object({
            minX: z.number(),
            minY: z.number(),
            maxX: z.number(),
            maxY: z.number(),
          })
          .optional(),
        spacing: z.number().positive(),
        layer: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertDrawingExists(session, args.drawing_id);
        assertLayerUnlocked(session, args.layer);
        const rawExtent = args.extent ?? session.sceneGraph.getGeoReference().extent;
        if (!rawExtent) {
          return mcpJson({
            success: false,
            error: "An extent is required to generate a coordinate grid",
          });
        }
        const extent: ProjectExtent = {
          minX: Math.min(rawExtent.minX, rawExtent.maxX),
          minY: Math.min(rawExtent.minY, rawExtent.maxY),
          maxX: Math.max(rawExtent.minX, rawExtent.maxX),
          maxY: Math.max(rawExtent.minY, rawExtent.maxY),
        };
        const xCount = Math.floor((extent.maxX - extent.minX) / args.spacing + 1e-9) + 1;
        const yCount = Math.floor((extent.maxY - extent.minY) / args.spacing + 1e-9) + 1;
        if (
          xCount > MAX_GRID_LINES_PER_AXIS ||
          yCount > MAX_GRID_LINES_PER_AXIS ||
          xCount + yCount > MAX_TOTAL_GRID_LINES
        ) {
          throw new Error(
            `Coordinate grid exceeds maximum line limit (${xCount} x-lines + ${yCount} y-lines > ${MAX_TOTAL_GRID_LINES}); increase spacing.`,
          );
        }

        const layer = ensureLayer(session, args.layer);
        const lineIds: string[] = [];
        const labelIds: string[] = [];
        const labelOffset = Math.max(args.spacing * 0.12, 1);

        for (let i = 0; i < xCount; i++) {
          const x = extent.minX + i * args.spacing;
          lineIds.push(
            session.sceneGraph.createLine([x, extent.minY, x, extent.maxY], {
              layer,
              properties: { kind: "coordinate_grid", axis: "x", value: x },
            }),
          );
          labelIds.push(
            session.sceneGraph.addEntity({
              type: "text",
              coords: [x, extent.minY - labelOffset],
              layer,
              properties: {
                kind: "coordinate_grid_label",
                axis: "x",
                value: x,
                content: formatGridTick(x),
              },
            }),
          );
        }
        for (let j = 0; j < yCount; j++) {
          const y = extent.minY + j * args.spacing;
          lineIds.push(
            session.sceneGraph.createLine([extent.minX, y, extent.maxX, y], {
              layer,
              properties: { kind: "coordinate_grid", axis: "y", value: y },
            }),
          );
          labelIds.push(
            session.sceneGraph.addEntity({
              type: "text",
              coords: [extent.minX - labelOffset, y],
              layer,
              properties: {
                kind: "coordinate_grid_label",
                axis: "y",
                value: y,
                content: formatGridTick(y),
              },
            }),
          );
        }

        const ids = [...lineIds, ...labelIds];
        ids.forEach((id) => session.drawingManager.addAnnotation(args.drawing_id, id));
        return mcpJson({
          success: true,
          entity_ids: ids,
          data: {
            count: ids.length,
            line_count: lineIds.length,
            label_count: labelIds.length,
            extent,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "batch_generate_svg",
    {
      description:
        "Generate SVG files for one or more drawings and write them into an output directory.",
      inputSchema: {
        drawing_ids: z.array(z.string()).min(1),
        output_dir: z.string().min(1),
      },
    },
    async (args) => {
      try {
        // Validate all drawing IDs before writing any output files
        const drawings = args.drawing_ids.map((id) =>
          assertDrawingExists(session, id),
        );
        await mkdir(args.output_dir, { recursive: true });
        const files: string[] = [];
        const usedNames = new Set<string>();
        for (let i = 0; i < drawings.length; i++) {
          const drawing = drawings[i];
          const filename = buildUniqueDrawingFilename(
            drawing.name,
            drawing.id,
            i,
            "svg",
            usedNames,
          );
          const filePath = path.join(args.output_dir, filename);
          await writeFile(
            filePath,
            renderDrawingSummarySvg(session, drawing.id),
            "utf8",
          );
          files.push(filePath);
        }
        return mcpJson({ success: true, data: { files, count: files.length } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "batch_generate_pdf",
    {
      description:
        "Generate PDF files for one or more drawings and write them into an output directory.",
      inputSchema: {
        drawing_ids: z.array(z.string()).min(1),
        output_dir: z.string().min(1),
      },
    },
    async (args) => {
      try {
        // Validate all drawing IDs before writing any output files
        const drawings = args.drawing_ids.map((id) =>
          assertDrawingExists(session, id),
        );
        await mkdir(args.output_dir, { recursive: true });
        const files: string[] = [];
        const usedNames = new Set<string>();
        for (let i = 0; i < drawings.length; i++) {
          const drawing = drawings[i];
          const filename = buildUniqueDrawingFilename(
            drawing.name,
            drawing.id,
            i,
            "pdf",
            usedNames,
          );
          const filePath = path.join(args.output_dir, filename);
          const { svg } = renderDrawingContentSvg(session, drawing.id);
          const pdfBuffer = await buildPdfFromSvg({
            title: drawing.name,
            svg,
            sheetSize: drawing.sheetSize,
            summaryLines: [
              `Template: ${drawing.template ?? "none"}`,
              `Sheet: ${drawing.sheetSize ?? "unspecified"}`,
              `Views: ${drawing.views.length}`,
              `Annotations: ${drawing.annotations.length}`,
            ],
          });
          await writeFile(filePath, pdfBuffer);
          files.push(filePath);
        }
        return mcpJson({ success: true, data: { files, count: files.length } });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
