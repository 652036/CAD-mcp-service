import { z } from "zod";

export const exportEncodingSchema = z.enum(["utf8", "base64", "both"]);
export type ExportEncoding = z.infer<typeof exportEncodingSchema>;

export const DEFAULT_MAX_INLINE_BINARY_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_MAX_INLINE_TEXT_BYTES = 8 * 1024 * 1024; // 8 MiB

export const inlineExportOptionsSchema = {
  encoding: exportEncodingSchema
    .optional()
    .describe('Inline output encoding: "utf8" (default), "base64", or "both".'),
};

export const diskExportOptionsSchema = {
  encoding: exportEncodingSchema
    .optional()
    .describe('Content encoding when content is returned: "utf8" (default), "base64", or "both".'),
  include_content: z
    .boolean()
    .optional()
    .describe("Include serialized content in the response (defaults to false when path is provided, true otherwise)."),
};

export const binaryExportOptionsSchema = {
  include_content: z
    .boolean()
    .optional()
    .describe("Include Base64-encoded binary data in the response (defaults to false when writing to disk, true otherwise)."),
};

export function createInlineExportOptionsSchema() {
  return {
    encoding: z
      .enum(["utf8", "base64", "both"])
      .optional()
      .describe('Inline output encoding: "utf8" (default), "base64", or "both".'),
  };
}

export function createDiskExportOptionsSchema() {
  return {
    encoding: z
      .enum(["utf8", "base64", "both"])
      .optional()
      .describe('Content encoding when content is returned: "utf8" (default), "base64", or "both".'),
    include_content: z
      .boolean()
      .optional()
      .describe("Include serialized content in the response (defaults to false when path is provided, true otherwise)."),
  };
}

export function createBinaryExportOptionsSchema(pathParamName: "path" | "output_path" = "path") {
  return {
    include_content: z
      .boolean()
      .optional()
      .describe(`Include Base64-encoded binary payload in the response (defaults to false when ${pathParamName} is provided, true otherwise).`),
  };
}

export type TextExportField = "content" | "dxf" | "svg";
export type Base64ExportField = "base64" | "dxf_base64" | "svg_base64";
export type BinaryBase64ExportField = "base64" | "dwg_base64" | "pdf_base64" | "zip_base64" | "png_base64" | "imageBase64";

export interface BuildTextExportPayloadOptions<
  TTextField extends TextExportField = "content",
  TBase64Field extends Base64ExportField = "base64",
> {
  textField?: TTextField;
  base64Field?: TBase64Field;
  path?: string;
  encoding?: ExportEncoding;
  includeContent?: boolean;
  maxInlineBytes?: number;
}

export interface BuildBinaryExportPayloadOptions<
  TBase64Field extends BinaryBase64ExportField = "base64",
> {
  base64Field?: TBase64Field;
  byteLengthField?: "byte_length" | "bytes";
  pathField?: "path" | "output_path";
  path?: string;
  includeContent?: boolean;
  maxInlineBytes?: number;
}

export function buildTextExportPayload<
  TTextField extends TextExportField = "content",
  TBase64Field extends Base64ExportField = "base64",
>(
  text: string,
  options: BuildTextExportPayloadOptions<TTextField, TBase64Field> = {},
): Record<string, unknown> {
  const textField = options.textField ?? ("content" as TTextField);
  const base64Field = options.base64Field ?? ("base64" as TBase64Field);
  const hasPath = Boolean(options.path);
  const shouldInclude = options.includeContent ?? !hasPath;
  const byteLength = Buffer.byteLength(text, "utf8");
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_TEXT_BYTES;

  const payload: Record<string, unknown> = {};

  if (shouldInclude) {
    const encoding: ExportEncoding = options.encoding ?? "utf8";
    const base64ByteLength = Math.ceil(byteLength / 3) * 4;
    const inlineBytes =
      encoding === "utf8"
        ? byteLength
        : encoding === "base64"
          ? base64ByteLength
          : byteLength + base64ByteLength;

    if (inlineBytes > maxInlineBytes) {
      const sizeDetail =
        encoding === "utf8"
          ? `${byteLength} bytes`
          : `${inlineBytes} inline bytes for encoding "${encoding}", ${byteLength} UTF-8 bytes`;
      throw new Error(
        `Text export payload (${sizeDetail}) exceeds inline limit of ${maxInlineBytes} bytes. Pass \`path\` and omit the include_content option for a disk-only export, or filter \`entity_ids\`.`,
      );
    }

    if (encoding === "utf8" || encoding === "both") {
      payload[textField] = text;
    }
    if (encoding === "base64" || encoding === "both") {
      payload[base64Field] = Buffer.from(text, "utf8").toString("base64");
    }
  }

  payload.byte_length = byteLength;

  if (hasPath) {
    payload.path = options.path;
  }

  return payload;
}

export function buildBinaryExportPayload<
  TBase64Field extends BinaryBase64ExportField = "base64",
>(
  data: Buffer | Uint8Array,
  options: BuildBinaryExportPayloadOptions<TBase64Field> = {},
): Record<string, unknown> {
  const base64Field = options.base64Field ?? ("base64" as TBase64Field);
  const byteLengthField = options.byteLengthField ?? "byte_length";
  const pathField = options.pathField ?? "path";
  const hasPath = Boolean(options.path);
  const shouldInclude = options.includeContent ?? !hasPath;
  const byteLength = data.byteLength;
  const maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BINARY_BYTES;

  const payload: Record<string, unknown> = {};

  if (shouldInclude) {
    const base64ByteLength = Math.ceil(byteLength / 3) * 4;
    if (base64ByteLength > maxInlineBytes) {
      throw new Error(
        `Binary export payload (${base64ByteLength} Base64 bytes, ${byteLength} raw bytes) exceeds inline limit of ${maxInlineBytes} bytes. Pass \`${pathField}\` and omit the include_content option for a disk-only export.`,
      );
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    payload[base64Field] = buf.toString("base64");
  }

  payload[byteLengthField] = byteLength;

  if (hasPath) {
    payload[pathField] = options.path;
  }

  return payload;
}
