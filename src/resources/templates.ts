import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeJsonParse } from "../utils/common.js";

const TEMPLATE_DIR = path.resolve(
  fileURLToPath(new URL("../../assets/templates", import.meta.url)),
);
const SAFE_TEMPLATE_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.json$/;

export type DrawingTemplateResource = {
  name: string;
  paperSize?: string;
  orientation?: string;
  titleBlock?: Record<string, unknown>;
  [key: string]: unknown;
};

export function getTemplateDirectory(): string {
  return TEMPLATE_DIR;
}

export async function listDrawingTemplates(): Promise<string[]> {
  const entries = await readdir(TEMPLATE_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
}

export async function readDrawingTemplate(
  filename: string,
): Promise<DrawingTemplateResource> {
  if (typeof filename !== "string" || filename.trim().length === 0) {
    throw new Error("Template name must be a non-empty string.");
  }
  const trimmed = filename.trim();
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes(":")
  ) {
    throw new Error(
      `Invalid template name "${filename}": path traversal and directory separators are not allowed.`,
    );
  }

  const normalized = trimmed.endsWith(".json") ? trimmed : `${trimmed}.json`;
  if (!SAFE_TEMPLATE_FILENAME.test(normalized)) {
    throw new Error(
      `Invalid template name "${filename}": must be a valid .json template filename.`,
    );
  }

  const available = await listDrawingTemplates();
  if (!available.includes(normalized)) {
    throw new Error(
      `Template not found: "${filename}". Available templates: ${available.join(", ")}`,
    );
  }

  const resolved = path.resolve(TEMPLATE_DIR, normalized);
  const expectedPrefix = TEMPLATE_DIR.endsWith(path.sep)
    ? TEMPLATE_DIR
    : `${TEMPLATE_DIR}${path.sep}`;
  if (!resolved.startsWith(expectedPrefix)) {
    throw new Error(
      `Invalid template path "${filename}": resolved path escapes template directory.`,
    );
  }

  const text = await readFile(resolved, "utf8");
  return safeJsonParse<DrawingTemplateResource>(text);
}
