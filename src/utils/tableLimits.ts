import { Buffer } from "node:buffer";

export const TABLE_LIMITS = Object.freeze({
  maxRows: 200,
  maxColumns: 50,
  maxCells: 5_000,
  maxRenderedPrimitives: 5_000,
  maxSvgBytes: 4 * 1024 * 1024,
});

export const TABLE_RENDER_LIMITS = Object.freeze({
  maxLogicalCells: 20_000,
  maxRenderedPrimitives: 20_000,
  maxSvgBytes: 8 * 1024 * 1024,
});

const SVG_MARKUP_BYTES_PER_PRIMITIVE = 512;
const MAX_XML_ESCAPE_EXPANSION = 6;

export interface ValidatedTableLayout {
  rows: number;
  cols: number;
  cells: readonly (readonly unknown[])[];
  maxChars: number;
  renderedPrimitives: number;
  estimatedSvgBytes: number;
}

function invalidTable(message: string): never {
  throw new Error(`Invalid table: ${message}`);
}

function readDimension(
  value: unknown,
  name: "rows" | "columns",
  maximum: number,
): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return invalidTable(`${name} must be a positive safe integer when provided`);
  }
  if (value > maximum) {
    return invalidTable(`${name} must not exceed ${maximum}`);
  }
  return value;
}

export function tableCellText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return invalidTable("cells must contain only strings, finite numbers, booleans, or null");
}

/**
 * Validate every dimension and render-amplification budget before a renderer
 * allocates output arrays or iterates the logical row-by-column product.
 */
export function validateTableLayout(
  properties: Readonly<Record<string, unknown>> | undefined,
): ValidatedTableLayout {
  const rowsProp = readDimension(properties?.rows, "rows", TABLE_LIMITS.maxRows);
  const colsProp = readDimension(properties?.cols, "columns", TABLE_LIMITS.maxColumns);
  const cellsValue = properties?.cells;
  if (cellsValue !== undefined && !Array.isArray(cellsValue)) {
    return invalidTable("cells must be an array of rows when provided");
  }

  const cells = (cellsValue ?? []) as unknown[];
  if (cells.length > TABLE_LIMITS.maxRows) {
    return invalidTable(`cell rows must not exceed ${TABLE_LIMITS.maxRows}`);
  }

  let maxRowLength = 0;
  for (const row of cells) {
    if (!Array.isArray(row)) {
      return invalidTable("each cells entry must be an array");
    }
    if (row.length > TABLE_LIMITS.maxColumns) {
      return invalidTable(`cell columns must not exceed ${TABLE_LIMITS.maxColumns}`);
    }
    maxRowLength = Math.max(maxRowLength, row.length);
  }

  const rows = Math.max(rowsProp, cells.length, 1);
  const cols = Math.max(colsProp, maxRowLength, 1);
  if (rows > Math.floor(TABLE_LIMITS.maxCells / cols)) {
    return invalidTable(`row-by-column cell count must not exceed ${TABLE_LIMITS.maxCells}`);
  }

  let maxChars = 4;
  let nonEmptyCells = 0;
  let cellTextBytes = 0;
  for (const row of cells as unknown[][]) {
    for (const value of row) {
      const text = tableCellText(value);
      maxChars = Math.max(maxChars, text.length);
      if (text.length > 0) {
        nonEmptyCells++;
        cellTextBytes += Buffer.byteLength(text, "utf8");
      }
    }
  }

  const renderedPrimitives = rows + cols - 1 + nonEmptyCells;
  if (renderedPrimitives > TABLE_LIMITS.maxRenderedPrimitives) {
    return invalidTable(
      `rendered primitive count must not exceed ${TABLE_LIMITS.maxRenderedPrimitives}`,
    );
  }

  const estimatedSvgBytes =
    renderedPrimitives * SVG_MARKUP_BYTES_PER_PRIMITIVE +
    cellTextBytes * MAX_XML_ESCAPE_EXPANSION;
  if (estimatedSvgBytes > TABLE_LIMITS.maxSvgBytes) {
    return invalidTable(`estimated SVG output must not exceed ${TABLE_LIMITS.maxSvgBytes} bytes`);
  }

  return {
    rows,
    cols,
    cells: cells as unknown[][],
    maxChars,
    renderedPrimitives,
    estimatedSvgBytes,
  };
}

/** Account for repeated, XML-escaped attributes resolved only by the renderer. */
export function estimateTableSvgOutputBytes(
  layout: ValidatedTableLayout,
  repeatedAttributes: readonly string[],
): number {
  const repeatedAttributeBytes = repeatedAttributes.reduce(
    (total, value) => total + Buffer.byteLength(value, "utf8") * MAX_XML_ESCAPE_EXPANSION,
    0,
  );
  return layout.estimatedSvgBytes + layout.renderedPrimitives * repeatedAttributeBytes;
}

export function assertTableSvgOutputBudget(
  layout: ValidatedTableLayout,
  repeatedAttributes: readonly string[],
): void {
  const estimatedSvgBytes = estimateTableSvgOutputBytes(layout, repeatedAttributes);
  if (estimatedSvgBytes > TABLE_LIMITS.maxSvgBytes) {
    invalidTable(`estimated SVG output must not exceed ${TABLE_LIMITS.maxSvgBytes} bytes`);
  }
}
