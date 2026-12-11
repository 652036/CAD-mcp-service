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
