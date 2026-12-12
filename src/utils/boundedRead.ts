import { open } from "node:fs/promises";

export const DEFAULT_MAX_READ_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface BoundedReadOptions {
  maxBytes?: number;
  label?: string;
}

export function getConfiguredMaxReadBytes(): number {
  const raw = process.env.CAD_MCP_MAX_READ_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_MAX_READ_BYTES;
}

export async function readFileBounded(
  filePath: string,
  options: BoundedReadOptions = {},
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? getConfiguredMaxReadBytes();
  const label = options.label ?? "Input file";
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes limit for ${label}: ${maxBytes}`);
  }

  const file = await open(filePath, "r");
  try {
    const stats = await file.stat();
    if (!stats.isFile() || !Number.isSafeInteger(stats.size) || stats.size < 0) {
      throw new Error(`${label} must be a regular file with a valid size.`);
    }
    if (stats.size > maxBytes) {
      throw new Error(
        `${label} size (${stats.size} bytes) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
      );
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkSize = Math.min(Math.max(stats.size, 1), 1024 * 1024);

    while (true) {
      const remaining = maxBytes - totalRead;
      // Read up to remaining + 1 bytes so we detect files that grew past maxBytes after fstat.
      const toRead = Math.min(chunkSize, remaining + 1);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await file.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new Error(
          `${label} exceeds maximum allowed read limit of ${maxBytes} bytes.`,
        );
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }

    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
  } finally {
    await file.close();
  }
}

export async function readTextFileBounded(
  filePath: string,
  options: BoundedReadOptions = {},
): Promise<string> {
  const buf = await readFileBounded(filePath, options);
  return buf.toString("utf8");
}

export interface InlineDecodeOptions extends BoundedReadOptions {
  encoding?: "utf8" | "base64";
}

export interface InlineBinaryDecodeOptions extends BoundedReadOptions {
  encoding?: "utf8" | "base64" | "latin1";
}

function resolveMaxReadBytes(options: BoundedReadOptions, label: string): number {
  const maxBytes = options.maxBytes ?? getConfiguredMaxReadBytes();
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid maxBytes limit for ${label}: ${maxBytes}`);
  }
  return maxBytes;
}

function estimateBase64DecodedBytes(base64: string): number {
  let nonWs = 0;
  let last1 = 0;
  let last2 = 0;
  for (let i = 0; i < base64.length; i++) {
    const ch = base64.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) continue;
    last2 = last1;
    last1 = ch;
    nonWs++;
  }
  if (nonWs === 0) return 0;
  const padding = (last1 === 61 ? 1 : 0) + (last2 === 61 ? 1 : 0);
  return Math.max(0, Math.floor((nonWs * 3) / 4) - padding);
}

export function assertInlineByteLimit(
  content: string,
  options: BoundedReadOptions = {},
): number {
  const label = options.label ?? "Inline content";
  const maxBytes = resolveMaxReadBytes(options, label);
  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > maxBytes) {
    throw new Error(
      `${label} size (${byteLength} bytes) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
    );
  }
  return byteLength;
}

export function decodeInlineBinaryBounded(
  content: string,
  options: InlineBinaryDecodeOptions = {},
): Buffer {
  const label = options.label ?? "Inline binary content";
  const maxBytes = resolveMaxReadBytes(options, label);
  const encoding = options.encoding ?? "base64";

  assertInlineByteLimit(content, { maxBytes, label });

  if (encoding === "base64") {
    const estimatedBytes = estimateBase64DecodedBytes(content);
    if (estimatedBytes > maxBytes) {
      throw new Error(
        `${label} decoded size (${estimatedBytes} bytes) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
      );
    }
    const decoded = Buffer.from(content, "base64");
    if (decoded.byteLength > maxBytes) {
      throw new Error(
        `${label} decoded size (${decoded.byteLength} bytes) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
      );
    }
    return decoded;
  }

  const byteLength = Buffer.byteLength(content, encoding);
  if (byteLength > maxBytes) {
    throw new Error(
      `${label} size (${byteLength} bytes) exceeds maximum allowed read limit of ${maxBytes} bytes.`,
    );
  }
  return Buffer.from(content, encoding);
}

export function decodeInlineTextBounded(
  content: string,
  options: InlineDecodeOptions = {},
): string {
  const label = options.label ?? "Inline text content";
  const maxBytes = resolveMaxReadBytes(options, label);
  assertInlineByteLimit(content, { maxBytes, label });
  if (options.encoding === "base64") {
    return decodeInlineBinaryBounded(content, { encoding: "base64", maxBytes, label }).toString("utf8");
  }
  return content;
}
