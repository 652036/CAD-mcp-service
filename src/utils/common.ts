import { promisify } from "node:util";
import { deflateRaw, deflateRawSync } from "node:zlib";
import { z } from "zod";
import type { Entity, Layer } from "../core/types.js";
import type { SceneGraph } from "../core/SceneGraph.js";
import { mcpJson } from "../tools/mcpJson.js";

export const DEFAULT_LAYER = "0";
export const FONT_FAMILY =
  "Microsoft YaHei, SimHei, PingFang SC, Noto Sans CJK SC, Arial, sans-serif";

export const lengthUnitSchema = z
  .enum(["mm", "cm", "m", "in", "inch", "ft"])
  .optional();

export const createLengthUnitSchema = (description = "Length unit for coordinates and dimensions (mm, cm, m, in, inch, ft; defaults to mm).") =>
  z.enum(["mm", "cm", "m", "in", "inch", "ft"]).optional().describe(description);

export const pointSchema = z.object({ x: z.number(), y: z.number() });

export const createPointSchema = (description = "2D point with x and y coordinates.") =>
  z.object({
    x: z.number().describe("X coordinate."),
    y: z.number().describe("Y coordinate."),
  }).describe(description);

export const createPoint3dSchema = (description = "2D/3D point with x, y, and optional z coordinates.") =>
  z.object({
    x: z.number().describe("X coordinate."),
    y: z.number().describe("Y coordinate."),
    z: z.number().optional().describe("Optional Z coordinate / elevation."),
  }).describe(description);

export const DEFAULT_PAGE_LIMIT = 200;
export const MAX_PAGE_LIMIT = 1000;
export const DEFAULT_ENTITY_IDS_LIMIT = DEFAULT_PAGE_LIMIT;

export function capEntityIds(
  entityIds: readonly string[],
  limit = DEFAULT_ENTITY_IDS_LIMIT,
): {
  entity_ids: string[];
  entity_ids_truncated?: true;
  entity_ids_total?: number;
} {
  if (entityIds.length <= limit) {
    return { entity_ids: [...entityIds] };
  }
  return {
    entity_ids: entityIds.slice(0, limit),
    entity_ids_truncated: true,
    entity_ids_total: entityIds.length,
  };
}

export function capNotFoundIds(
  notFound: readonly string[],
  limit = DEFAULT_ENTITY_IDS_LIMIT,
): {
  not_found: string[];
  not_found_truncated?: true;
  not_found_total?: number;
} {
  if (notFound.length <= limit) {
    return { not_found: [...notFound] };
  }
  return {
    not_found: notFound.slice(0, limit),
    not_found_truncated: true,
    not_found_total: notFound.length,
  };
}

export function capSkippedIds<T = string>(
  skipped: readonly T[],
  limit = DEFAULT_ENTITY_IDS_LIMIT,
): {
  skipped_ids: T[];
  skipped_count: number;
  skipped_ids_truncated?: true;
  skipped_ids_total?: number;
} {
  if (skipped.length <= limit) {
    return { skipped_ids: [...skipped], skipped_count: skipped.length };
  }
  return {
    skipped_ids: skipped.slice(0, limit),
    skipped_count: skipped.length,
    skipped_ids_truncated: true,
    skipped_ids_total: skipped.length,
  };
}

export function formatUnknownEntityIdsWarning(
  notFound: readonly string[],
  limit = DEFAULT_ENTITY_IDS_LIMIT,
): string {
  if (notFound.length <= limit) {
    return `Unknown entity ids: ${notFound.join(", ")}`;
  }
  return `Unknown entity ids (showing first ${limit} of ${notFound.length}): ${notFound.slice(0, limit).join(", ")}`;
}

export function createPaginationSchema(
  defaultLimit = DEFAULT_PAGE_LIMIT,
  maxLimit = MAX_PAGE_LIMIT,
) {
  return {
    limit: z
      .number()
      .int()
      .positive()
      .max(maxLimit)
      .optional()
      .describe(`Maximum number of entities to return per page (default ${defaultLimit}, max ${maxLimit}).`),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Zero-based starting index into the matching entity list (default 0)."),
  };
}

export interface PaginationResult<T> {
  items: T[];
  count: number;
  total_count: number;
  offset: number;
  limit: number;
  has_more: boolean;
}

export function paginateItems<T>(
  items: readonly T[],
  options: { limit?: number; offset?: number; defaultLimit?: number } = {},
): PaginationResult<T> {
  const total_count = items.length;
  const offset = options.offset ?? 0;
  const limit = options.limit ?? options.defaultLimit ?? DEFAULT_PAGE_LIMIT;
  const page = items.slice(offset, offset + limit);
  const has_more = offset + page.length < total_count;
  return {
    items: page,
    count: page.length,
    total_count,
    offset,
    limit,
    has_more,
  };
}

export const createJsonValueSchema = (description?: string) => {
  const leaf = () => z.union([z.string(), z.number(), z.boolean(), z.null()]);
  const level1 = () => z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(leaf()),
    z.record(z.string(), leaf()),
  ]);
  const level2 = () => z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(level1()),
    z.record(z.string(), level1()),
  ]);
  const valueSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(level2()),
    z.record(z.string(), level2()),
  ]);
  return description ? valueSchema.describe(description) : valueSchema;
};

export const createJsonRecordSchema = (description?: string) => {
  const recordSchema = z.record(z.string(), createJsonValueSchema());
  return description ? recordSchema.describe(description) : recordSchema;
};

export function snapZero(n: number, eps = 1e-12): number {
  return Math.abs(n) < eps ? 0 : n;
}

export function isUnsafePropertyKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function hasUnsafePropertyKeyDeep(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasUnsafePropertyKeyDeep(value[i], seen)) return true;
    }
    return false;
  }
  const obj = value as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (isUnsafePropertyKey(k)) return true;
    if (hasUnsafePropertyKeyDeep(obj[k], seen)) return true;
  }
  return Object.prototype.hasOwnProperty.call(obj, "__proto__");
}

function mayContainUnsafeJsonKey(text: string): boolean {
  return (
    text.includes("__proto__") ||
    text.includes("constructor") ||
    text.includes("prototype") ||
    text.includes("\\u")
  );
}

function sanitizeParsedJsonInPlace(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item !== null && typeof item === "object") {
        sanitizeParsedJsonInPlace(item);
      }
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    if (isUnsafePropertyKey(key)) {
      delete obj[key];
      continue;
    }
    const child = obj[key];
    if (child !== null && typeof child === "object") {
      sanitizeParsedJsonInPlace(child);
    }
  }
}

export function safeJsonParse<T = unknown>(text: string): T {
  const parsed = JSON.parse(text) as T;
  if (parsed !== null && typeof parsed === "object" && mayContainUnsafeJsonKey(text)) {
    sanitizeParsedJsonInPlace(parsed);
  }
  return parsed;
}

export function sanitizeJsonValue<T>(value: T): T {
  return fastClone(value);
}

/** Fast structural deep clone for JSON-compatible CAD data (15-30x faster than JSON roundtrip). */
export function fastClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      const v = value[i];
      out[i] = v !== null && typeof v === "object" ? fastClone(v) : v;
    }
    return out as unknown as T;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k in src) {
    if (Object.prototype.hasOwnProperty.call(src, k) && !isUnsafePropertyKey(k)) {
      const v = src[k];
      if (v !== undefined) {
        out[k] = v !== null && typeof v === "object" ? fastClone(v) : v;
      }
    }
  }
  return out as T;
}

export function cloneEntityFast(e: Entity): Entity {
  const out: Record<string, unknown> = {
    ...e,
    coords: e.coords.slice(),
  };
  if (e.properties !== undefined) {
    out.properties = fastClone(e.properties);
  }
  return out as unknown as Entity;
}

export function cloneLayerFast(l: Layer): Layer {
  return { ...l };
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const deflateRawAsync = promisify(deflateRaw);

function toZipRawBuffer(data: Uint8Array | Buffer): Buffer {
  return Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function assembleStoreZip(
  entries: Array<{ name: string; rawBuf: Buffer; payload: Buffer }>,
  compress: boolean,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const method = compress ? 8 : 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const { rawBuf, payload } = entry;
    const crc = crc32(rawBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(compress ? 0 : 0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(compress ? 0 : 0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + payload.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function buildStoreZip(
  entries: Array<{ name: string; data: Uint8Array | Buffer }>,
  compress = false,
): Buffer {
  const prepared = entries.map((entry) => {
    const rawBuf = toZipRawBuffer(entry.data);
    const payload = compress ? deflateRawSync(rawBuf) : rawBuf;
    return { name: entry.name, rawBuf, payload };
  });
  return assembleStoreZip(prepared, compress);
}

export async function buildStoreZipAsync(
  entries: Array<{ name: string; data: Uint8Array | Buffer }>,
  compress = false,
): Promise<Buffer> {
  const prepared = entries.map(({ name, data }) => {
    // Native compression and ZIP metadata must read the same bytes after yielding.
    const rawBuf = compress ? Buffer.from(data) : toZipRawBuffer(data);
    return { name, rawBuf, payload: rawBuf };
  });
  if (compress) {
    for (const entry of prepared) {
      entry.payload = await deflateRawAsync(entry.rawBuf);
    }
  }
  return assembleStoreZip(prepared, compress);
}

export function toolError(err: unknown): ReturnType<typeof mcpJson> {
  return {
    ...mcpJson({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    }),
    isError: true,
  };
}

export function ensureLayerForCreate(
  sceneGraph: SceneGraph,
  layer?: string,
): string {
  const name = layer && layer.length > 0 ? layer : DEFAULT_LAYER;
  if (!sceneGraph.getLayers().has(name)) {
    sceneGraph.createLayer(name);
  }
  return name;
}

export function assertLayerUnlocked(
  sceneGraph: SceneGraph,
  layer?: string,
): string {
  const name = layer && layer.length > 0 ? layer : DEFAULT_LAYER;
  if (sceneGraph.getLayers().get(name)?.locked) {
    throw new Error(`Layer "${name}" is locked`);
  }
  return name;
}

export function getLayerColorMap(sceneGraph: SceneGraph): Map<string, string> {
  const map = new Map<string, string>();
  for (const layer of sceneGraph.getLayers().values()) {
    if (layer.color) map.set(layer.name, layer.color);
  }
  return map;
}
