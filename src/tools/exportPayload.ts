import { z } from "zod";

export const exportEncodingSchema = z.enum(["utf8", "base64", "both"]);
export type ExportEncoding = z.infer<typeof exportEncodingSchema>;

export const inlineExportOptionsSchema = {
  encoding: exportEncodingSchema.optional(),
};

export const diskExportOptionsSchema = {
  encoding: exportEncodingSchema.optional(),
  include_content: z.boolean().optional(),
};

export type TextExportField = "content" | "dxf" | "svg";
export type Base64ExportField = "base64" | "dxf_base64" | "svg_base64";

export interface BuildTextExportPayloadOptions<
  TTextField extends TextExportField = "content",
  TBase64Field extends Base64ExportField = "base64",
> {
  textField?: TTextField;
  base64Field?: TBase64Field;
  path?: string;
  encoding?: ExportEncoding;
  includeContent?: boolean;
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

  const payload: Record<string, unknown> = {};

  if (shouldInclude) {
    const encoding: ExportEncoding = options.encoding ?? "utf8";
    if (encoding === "utf8" || encoding === "both") {
      payload[textField] = text;
    }
    if (encoding === "base64" || encoding === "both") {
      const buf = Buffer.from(text, "utf8");
      payload[base64Field] = buf.toString("base64");
      payload.byte_length = buf.byteLength;
    } else {
      payload.byte_length = Buffer.byteLength(text, "utf8");
    }
  } else {
    payload.byte_length = Buffer.byteLength(text, "utf8");
  }

  if (hasPath) {
    payload.path = options.path;
  }

  return payload;
}
