import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import sharp from "sharp";
import { MAX_PREVIEW_DIMENSION, validatePreviewDimensions } from "../core/Renderer.js";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { validateGeoTiffPreviewRead, withGeoTiffImage } from "../utils/geoTiffRead.js";
import { resolveSafeWritePath } from "../utils/pathConfinement.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { buildBinaryExportPayload, createBinaryExportOptionsSchema } from "./exportPayload.js";
import { mcpJson } from "./mcpJson.js";

const DEFAULT_RASTER_PREVIEW_DIMENSION = 1024;
export const PIXEL_YIELD_CHUNK = 65_536;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

type GeoTiffSummary = {
  path: string; width: number; height: number; samplesPerPixel: number;
  bitsPerSample?: number; sampleFormat?: number; noData?: number | null;
  bbox: { minX: number; minY: number; maxX: number; maxY: number };
  origin?: [number, number]; resolution?: [number, number];
  crs?: { code?: string; epsg?: number; description?: string };
};

async function resolveRegularFilePath(filePath: string): Promise<string> {
  const canonicalPath = await resolveAllowedReadPath(filePath, { allowMissing: true });
  const stats = await stat(canonicalPath).catch(() => null);
  if (!stats) throw new Error(`File not found: ${filePath}`);
  if (!stats.isFile()) throw new Error(`Raster path is not a regular file: ${filePath}`);
  return canonicalPath;
}

function readGdalNoData(image: { getGDALNoData?: () => number | null; fileDirectory?: unknown }): number | null {
  try {
    const val = image.getGDALNoData?.();
    if (typeof val === "number" && Number.isFinite(val)) return val;
  } catch { /* fallback to fileDirectory */ }
  const raw = (image.fileDirectory as Record<string, unknown> | undefined)?.GDAL_NODATA;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.replace(/\0+$/g, "").trim();
    const parsed = cleaned !== "" ? Number(cleaned) : NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

async function loadGeoTiffSummary(filePath: string): Promise<GeoTiffSummary> {
  const safePath = await resolveRegularFilePath(filePath);
  return withGeoTiffImage(safePath, (image) => {
    const width = image.getWidth(), height = image.getHeight(), samplesPerPixel = image.getSamplesPerPixel();
    const fd = image.fileDirectory as unknown as Record<string, unknown>;
    const bitsPerSample = (fd.BitsPerSample as number[] | undefined)?.[0];
    const sampleFormat = (fd.SampleFormat as number[] | undefined)?.[0];

    let origin: [number, number] | undefined, resolution: [number, number] | undefined;
    let bbox: GeoTiffSummary["bbox"];
    try {
      const o = image.getOrigin(), r = image.getResolution();
      origin = [o[0], o[1]]; resolution = [r[0], r[1]];
      const maxX = origin[0] + resolution[0] * width, minY = origin[1] + resolution[1] * height;
      bbox = { minX: Math.min(origin[0], maxX), minY: Math.min(origin[1], minY), maxX: Math.max(origin[0], maxX), maxY: Math.max(origin[1], minY) };
    } catch {
      bbox = { minX: 0, minY: 0, maxX: width, maxY: height };
    }

    let crs: GeoTiffSummary["crs"] | undefined;
    const gk = image.getGeoKeys?.() as Record<string, unknown> | undefined;
    if (gk) {
      const epsg = (gk.ProjectedCSTypeGeoKey ?? gk.GeographicTypeGeoKey) as number | undefined;
      if (epsg) crs = { code: `EPSG:${epsg}`, epsg };
      const description = (gk.PCSCitationGeoKey ?? gk.GTCitationGeoKey) as string | undefined;
      if (description) crs = { ...(crs ?? {}), description };
    }
    return { path: safePath, width, height, samplesPerPixel, bitsPerSample, sampleFormat, noData: readGdalNoData(image), bbox, origin, resolution, crs };
  });
}

type BandBounds = { min: number; max: number };
type BandStretchParams = { min: number; range: number; constant: number };

function finalizeBandStretch(min: number, max: number): BandStretchParams {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, range: 0, constant: 0 };
  if (max === min) return { min, range: 0, constant: min >= 0 && min <= 255 ? Math.round(min) : 128 };
  return { min, range: max - min, constant: -1 };
}

function scanSingleBandBoundsChunk(
  band: ArrayLike<number>,
  start: number,
  end: number,
  hasNoData: boolean,
  noDataVal: number,
  noDataTol: number,
  bounds: BandBounds,
): void {
  let min = bounds.min;
  let max = bounds.max;
  if (hasNoData) {
    for (let i = start; i < end; i += 1) {
      const v = band[i];
      if (Number.isFinite(v) && Math.abs(v - noDataVal) > noDataTol) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
  } else {
    for (let i = start; i < end; i += 1) {
      const v = band[i];
      if (Number.isFinite(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
  }
  bounds.min = min;
  bounds.max = max;
}

function scanRgbBoundsChunk(
  b0: ArrayLike<number>,
  b1: ArrayLike<number>,
  b2: ArrayLike<number>,
  start: number,
  end: number,
  hasNoData: boolean,
  noDataVal: number,
  noDataTol: number,
  bounds0: BandBounds,
  bounds1: BandBounds,
  bounds2: BandBounds,
): void {
  let min0 = bounds0.min, max0 = bounds0.max;
  let min1 = bounds1.min, max1 = bounds1.max;
  let min2 = bounds2.min, max2 = bounds2.max;
  if (hasNoData) {
    for (let i = start; i < end; i += 1) {
      const v0 = b0[i];
      if (Number.isFinite(v0) && Math.abs(v0 - noDataVal) > noDataTol) {
        if (v0 < min0) min0 = v0;
        if (v0 > max0) max0 = v0;
      }
      const v1 = b1[i];
      if (Number.isFinite(v1) && Math.abs(v1 - noDataVal) > noDataTol) {
        if (v1 < min1) min1 = v1;
        if (v1 > max1) max1 = v1;
      }
      const v2 = b2[i];
      if (Number.isFinite(v2) && Math.abs(v2 - noDataVal) > noDataTol) {
        if (v2 < min2) min2 = v2;
        if (v2 > max2) max2 = v2;
      }
    }
  } else {
    for (let i = start; i < end; i += 1) {
      const v0 = b0[i];
      if (Number.isFinite(v0)) {
        if (v0 < min0) min0 = v0;
        if (v0 > max0) max0 = v0;
      }
      const v1 = b1[i];
      if (Number.isFinite(v1)) {
        if (v1 < min1) min1 = v1;
        if (v1 > max1) max1 = v1;
      }
      const v2 = b2[i];
      if (Number.isFinite(v2)) {
        if (v2 < min2) min2 = v2;
        if (v2 > max2) max2 = v2;
      }
    }
  }
  bounds0.min = min0; bounds0.max = max0;
  bounds1.min = min1; bounds1.max = max1;
  bounds2.min = min2; bounds2.max = max2;
}

function packRgbRgbaChunk(
  b0: ArrayLike<number>,
  b1: ArrayLike<number>,
  b2: ArrayLike<number>,
  start: number,
  end: number,
  hasNoData: boolean,
  noDataVal: number,
  noDataTol: number,
  s0: BandStretchParams,
  s1: BandStretchParams,
  s2: BandStretchParams,
  rgba: Uint8Array,
): number {
  const min0 = s0.min, range0 = s0.range, c0 = s0.constant;
  const min1 = s1.min, range1 = s1.range, c1 = s1.constant;
  const min2 = s2.min, range2 = s2.range, c2 = s2.constant;
  let noDataPixelCount = 0;
  for (let i = start; i < end; i += 1) {
    const v0 = b0[i], v1 = b1[i], v2 = b2[i];
    if (
      !Number.isFinite(v0) || !Number.isFinite(v1) || !Number.isFinite(v2) ||
      (hasNoData &&
        Math.abs(v0 - noDataVal) <= noDataTol &&
        Math.abs(v1 - noDataVal) <= noDataTol &&
        Math.abs(v2 - noDataVal) <= noDataTol)
    ) {
      noDataPixelCount += 1;
      continue;
    }
    const o = i * 4;
    rgba[o] = range0 === 0 ? c0 : Math.max(0, Math.min(255, Math.round(((v0 - min0) / range0) * 255)));
    rgba[o + 1] = range1 === 0 ? c1 : Math.max(0, Math.min(255, Math.round(((v1 - min1) / range1) * 255)));
    rgba[o + 2] = range2 === 0 ? c2 : Math.max(0, Math.min(255, Math.round(((v2 - min2) / range2) * 255)));
    rgba[o + 3] = 255;
  }
  return noDataPixelCount;
}

function packGrayscaleRgbaChunk(
  b0: ArrayLike<number>,
  start: number,
  end: number,
  hasNoData: boolean,
  noDataVal: number,
  noDataTol: number,
  s0: BandStretchParams,
  rgba: Uint8Array,
): number {
  const min0 = s0.min, range0 = s0.range, c0 = s0.constant;
  let noDataPixelCount = 0;
  for (let i = start; i < end; i += 1) {
    const raw = b0[i];
    if (!Number.isFinite(raw) || (hasNoData && Math.abs(raw - noDataVal) <= noDataTol)) {
      noDataPixelCount += 1;
      continue;
    }
    const v = range0 === 0 ? c0 : Math.max(0, Math.min(255, Math.round(((raw - min0) / range0) * 255)));
    const o = i * 4;
    rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
  }
  return noDataPixelCount;
}

export async function encodeRasterBandsToRgba(
  raster: ArrayLike<number>[],
  pixelCount: number,
  samplesPerPixel: number,
  noData: number | null,
  onChunkYield: () => Promise<void> = yieldToEventLoop,
): Promise<{ rgba: Uint8Array; noDataPixelCount: number }> {
  const rgba = new Uint8Array(pixelCount * 4);
  const hasNoData = noData !== null && Number.isFinite(noData);
  const noDataVal = hasNoData ? noData : 0;
  const noDataTol = hasNoData ? Math.max(1e-6, Math.abs(noDataVal) * 1e-6) : 0;
  const isRgb = Math.min(samplesPerPixel, 3) >= 3;
  let noDataPixelCount = 0;

  if (isRgb) {
    const b0 = raster[0], b1 = raster[1], b2 = raster[2];
    const bounds0: BandBounds = { min: Infinity, max: -Infinity };
    const bounds1: BandBounds = { min: Infinity, max: -Infinity };
    const bounds2: BandBounds = { min: Infinity, max: -Infinity };
    for (let start = 0; start < pixelCount; start += PIXEL_YIELD_CHUNK) {
      if (start > 0) await onChunkYield();
      const end = Math.min(start + PIXEL_YIELD_CHUNK, pixelCount);
      scanRgbBoundsChunk(b0, b1, b2, start, end, hasNoData, noDataVal, noDataTol, bounds0, bounds1, bounds2);
    }
    const s0 = finalizeBandStretch(bounds0.min, bounds0.max);
    const s1 = finalizeBandStretch(bounds1.min, bounds1.max);
    const s2 = finalizeBandStretch(bounds2.min, bounds2.max);
    for (let start = 0; start < pixelCount; start += PIXEL_YIELD_CHUNK) {
      if (start > 0) await onChunkYield();
      const end = Math.min(start + PIXEL_YIELD_CHUNK, pixelCount);
      noDataPixelCount += packRgbRgbaChunk(b0, b1, b2, start, end, hasNoData, noDataVal, noDataTol, s0, s1, s2, rgba);
    }
  } else {
    const b0 = raster[0];
    const bounds0: BandBounds = { min: Infinity, max: -Infinity };
    for (let start = 0; start < pixelCount; start += PIXEL_YIELD_CHUNK) {
      if (start > 0) await onChunkYield();
      const end = Math.min(start + PIXEL_YIELD_CHUNK, pixelCount);
      scanSingleBandBoundsChunk(b0, start, end, hasNoData, noDataVal, noDataTol, bounds0);
    }
    const s0 = finalizeBandStretch(bounds0.min, bounds0.max);
    for (let start = 0; start < pixelCount; start += PIXEL_YIELD_CHUNK) {
      if (start > 0) await onChunkYield();
      const end = Math.min(start + PIXEL_YIELD_CHUNK, pixelCount);
      noDataPixelCount += packGrayscaleRgbaChunk(b0, start, end, hasNoData, noDataVal, noDataTol, s0, rgba);
    }
  }

  return { rgba, noDataPixelCount };
}

async function decodeGeoTiffToPng(filePath: string, maxWidth: number, maxHeight: number) {
  const { outW, outH, noData, samplesPerPixel, raster } = await withGeoTiffImage(filePath, async (image, source) => {
    const samples = await validateGeoTiffPreviewRead(image, source);
    const fullW = image.getWidth(), fullH = image.getHeight();
    const samplesPerPixel = image.getSamplesPerPixel();

    const scale = Math.min(maxWidth / fullW, maxHeight / fullH, 1);
    const outW = Math.max(1, Math.floor(fullW * scale)), outH = Math.max(1, Math.floor(fullH * scale));
    validatePreviewDimensions(outW, outH);
    const noData = readGdalNoData(image);
    const raster = (await image.readRasters({
      width: outW, height: outH, samples, interleave: false,
      resampleMethod: noData !== null ? "nearest" : undefined,
    })) as unknown as ArrayLike<number>[];
    return { outW, outH, noData, samplesPerPixel, raster };
  });

  const { rgba, noDataPixelCount } = await encodeRasterBandsToRgba(raster, outW * outH, samplesPerPixel, noData);
  const pngBuffer = await sharp(rgba, { raw: { width: outW, height: outH, channels: 4 } }).png().toBuffer();
  return { pngBuffer, width: outW, height: outH, noData, noDataPixelCount };
}

export const RASTER_TOOL_NAMES = [
  "import_geotiff_metadata", "attach_raster_layer", "list_raster_layers", "get_raster_layer",
  "remove_raster_layer", "set_raster_layer_visible", "rename_raster_layer", "render_raster_layer_png",
] as const;

export function registerRasterTools(server: McpServer, session: CadSession): void {
  const reg = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: T,
    fn: (args: z.infer<z.ZodObject<T>>) => unknown | Promise<unknown>,
  ) => {
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape }, async (args) => {
      try { return mcpJson({ success: true, data: await fn(args as unknown as z.infer<z.ZodObject<T>>) }); } catch (err) { return toolError(err); }
    });
  };

  reg(
    "import_geotiff_metadata",
    "Read a GeoTIFF file and return width / height / sample format / bbox / origin / resolution / CRS without attaching it to the session. Use attach_raster_layer to keep it as a session basemap.",
    { path: z.string().min(1).describe("Local path to the GeoTIFF file to inspect.") },
    (args) => loadGeoTiffSummary(args.path),
  );

  reg(
    "attach_raster_layer",
    "Attach a GeoTIFF on disk to the session as a raster basemap layer. Pass the id of an unresolved restored layer to reattach it explicitly. Returns the assigned layer id and parsed metadata. Use list_raster_layers / render_raster_layer_png afterwards.",
    {
      path: z.string().min(1).describe("Local path to the GeoTIFF file to attach."),
      name: z.string().optional().describe("Optional display name for the raster layer (defaults to filename)."),
      id: z.string().optional().describe("Optional existing raster layer ID to reattach or overwrite."),
      visible: z.boolean().optional().describe("Initial visibility flag for the raster layer."),
    },
    async (args) => {
      const canonicalPath = await resolveRegularFilePath(args.path);
      const s = await loadGeoTiffSummary(canonicalPath);
      const existing = args.id ? session.rasterStore.get(args.id) : undefined;
      return session.rasterStore.attach({
        name: args.name ?? existing?.name ?? path.basename(args.path), path: canonicalPath, width: s.width, height: s.height,
        samplesPerPixel: s.samplesPerPixel, bitsPerSample: s.bitsPerSample, sampleFormat: s.sampleFormat,
        bbox: s.bbox, origin: s.origin, resolution: s.resolution, crs: s.crs, id: args.id, visible: args.visible ?? existing?.visible,
      });
    },
  );

  reg("list_raster_layers", "List all raster (basemap) layers attached to the session.", {}, () => {
    const layers = session.rasterStore.list();
    return { layers, count: layers.length };
  });

  reg("get_raster_layer", "Return one raster layer record by id.", { id: z.string().min(1).describe("Raster layer ID to fetch.") }, (args) => {
    const layer = session.rasterStore.get(args.id);
    if (!layer) throw new Error(`Raster layer not found: ${args.id}`);
    return layer;
  });

  reg("remove_raster_layer", "Remove a raster layer by id.", { id: z.string().min(1).describe("Raster layer ID to remove.") }, (args) => {
    if (!session.rasterStore.remove(args.id)) throw new Error(`Raster layer not found: ${args.id}`);
    return { removed: args.id };
  });

  reg(
    "set_raster_layer_visible",
    "Toggle a raster layer's visibility flag.",
    {
      id: z.string().min(1).describe("Raster layer ID to update."),
      visible: z.boolean().describe("True to show the raster layer, false to hide it."),
    },
    (args) => session.rasterStore.setVisible(args.id, args.visible),
  );

  reg(
    "rename_raster_layer",
    "Rename a raster layer for human reference.",
    {
      id: z.string().min(1).describe("Raster layer ID to rename."),
      name: z.string().min(1).describe("New display name for the raster layer."),
    },
    (args) => session.rasterStore.rename(args.id, args.name),
  );

  reg(
    "render_raster_layer_png",
    `Decode an explicitly attached raster layer (or a GeoTIFF path supplied in this call) into a PNG preview up to ${MAX_PREVIEW_DIMENSION} pixels per side, subject to a source read budget. Restored project layers must be reattached first. Single-band rasters are auto-stretched to grayscale; multi-band rasters use the first three bands. Returns base64 PNG bytes inline when \`output_path\` is omitted, or metadata only by default when \`output_path\` is provided (pass \`include_content: true\` to also include base64).`,
    {
      id: z.string().optional().describe("Attached raster layer ID to render (mutually optional with path)."),
      path: z.string().optional().describe("Direct local GeoTIFF file path to render (alternative to id)."),
      max_width: z.number().int().positive().max(MAX_PREVIEW_DIMENSION).optional().describe(`Maximum output PNG width in pixels (default ${DEFAULT_RASTER_PREVIEW_DIMENSION}, max ${MAX_PREVIEW_DIMENSION}).`),
      max_height: z.number().int().positive().max(MAX_PREVIEW_DIMENSION).optional().describe(`Maximum output PNG height in pixels (default ${DEFAULT_RASTER_PREVIEW_DIMENSION}, max ${MAX_PREVIEW_DIMENSION}).`),
      output_path: z.string().optional().describe("Optional destination file path to write the rendered PNG to disk."),
      ...createBinaryExportOptionsSchema("output_path"),
    },
    async (args) => {
      const maxWidth = args.max_width ?? DEFAULT_RASTER_PREVIEW_DIMENSION;
      const maxHeight = args.max_height ?? DEFAULT_RASTER_PREVIEW_DIMENSION;
      validatePreviewDimensions(maxWidth, maxHeight);
      const safeOutputPath = args.output_path !== undefined
        ? await resolveSafeWritePath(args.output_path)
        : undefined;
      let filePath: string | undefined;
      if (args.path) {
        filePath = await resolveRegularFilePath(args.path);
      } else if (args.id) {
        const layer = session.rasterStore.get(args.id);
        if (!layer) throw new Error(`Raster layer not found: ${args.id}`);
        const approvedPath = session.rasterStore.getApprovedPath(args.id);
        if (!approvedPath) {
          throw new Error(
            `Raster layer path is not approved: ${args.id}. ` +
            "Reattach it with `attach_raster_layer` and an explicit `path` before rendering.",
          );
        }
        filePath = await resolveRegularFilePath(approvedPath);
      }
      if (!filePath) throw new Error("Either `id` or `path` is required");
      const { pngBuffer, width, height, noData, noDataPixelCount } = await decodeGeoTiffToPng(filePath, maxWidth, maxHeight);
      const payload = buildBinaryExportPayload(pngBuffer, {
        base64Field: "png_base64",
        byteLengthField: "byte_length",
        pathField: "output_path",
        path: safeOutputPath,
        includeContent: args.include_content,
      });
      if (safeOutputPath) {
        await mkdir(path.dirname(safeOutputPath), { recursive: true });
        await writeFile(safeOutputPath, pngBuffer);
      }
      return {
        mimeType: "image/png",
        ...payload,
        width, height, no_data: noData, nodata_pixel_count: noDataPixelCount,
      };
    },
  );
}
