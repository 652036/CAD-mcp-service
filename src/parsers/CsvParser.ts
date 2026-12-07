import type { NewEntity2D } from "../core/types.js";

/** Slice-based RFC 4180 CSV parser (avoids char-by-char string concat). */
function parseCsvMatrix(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = input.length;
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;

  while (i < len) {
    let field = "";
    // Skip leading spaces before potential opening quote
    let start = i;
    while (i < len && input.charCodeAt(i) === 32) i++;
    if (i < len && input.charCodeAt(i) === 34) {
      // Quoted field
      i++; // skip opening quote
      const parts: string[] = [];
      let segStart = i;
      while (i < len) {
        const c = input.charCodeAt(i);
        if (c === 34) {
          if (i + 1 < len && input.charCodeAt(i + 1) === 34) {
            parts.push(input.slice(segStart, i), '"');
            i += 2;
            segStart = i;
          } else {
            parts.push(input.slice(segStart, i));
            i++; // skip closing quote
            break;
          }
        } else {
          i++;
        }
      }
      field = parts.length === 1 ? parts[0] : parts.join("");
      // Consume until comma or newline
      while (i < len) {
        const c = input.charCodeAt(i);
        if (c === 44 || c === 10 || c === 13) break;
        i++;
      }
      field = field.trim();
    } else {
      i = start;
      while (i < len) {
        const c = input.charCodeAt(i);
        if (c === 44 || c === 10 || c === 13) break;
        i++;
      }
      field = input.slice(start, i).trim();
    }
    row.push(field);

    if (i >= len) {
      if (!(row.length === 1 && row[0] === "")) rows.push(row);
      break;
    }
    const sep = input.charCodeAt(i);
    if (sep === 44) {
      i++;
      if (i === len) {
        row.push("");
        rows.push(row);
      }
    } else {
      if (sep === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) i += 2;
      else i++;
      if (!(row.length === 1 && row[0] === "")) rows.push(row);
      row = [];
    }
  }
  return rows;
}

export type CsvPointImportOptions = {
  xColumn?: string;
  yColumn?: string;
  zColumn?: string;
  idColumn?: string;
  kind?: string;
  layer?: string;
};

export function parseCsvRows(text: string): Array<Record<string, string>> {
  const matrix = parseCsvMatrix(text);
  if (matrix.length === 0) return [];
  const headers = matrix[0];
  const out = new Array<Record<string, string>>(matrix.length - 1);
  for (let r = 1; r < matrix.length; r++) {
    const vals = matrix[r];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) obj[headers[c]] = vals[c] ?? "";
    out[r - 1] = obj;
  }
  return out;
}

export type CsvPointParseResult = {
  entities: NewEntity2D[];
  skipped: number;
  totalRows: number;
};

export function parseCsvPointsWithStats(
  text: string,
  options: CsvPointImportOptions = {},
): CsvPointParseResult {
  const matrix = parseCsvMatrix(text);
  if (matrix.length <= 1) return { entities: [], skipped: 0, totalRows: 0 };
  const headers = matrix[0];
  const xColumn = options.xColumn ?? "x";
  const yColumn = options.yColumn ?? "y";
  const zColumn = options.zColumn;
  const idColumn = options.idColumn;
  const kind = options.kind ?? "sampling_point";
  const xIdx = headers.indexOf(xColumn);
  const yIdx = headers.indexOf(yColumn);
  const zIdx = zColumn ? headers.indexOf(zColumn) : -1;
  const idIdx = idColumn ? headers.indexOf(idColumn) : -1;

  const extraCols: Array<{ idx: number; key: string }> = [];
  for (let c = 0; c < headers.length; c++) {
    const h = headers[c];
    if (c === xIdx || c === yIdx || c === zIdx || c === idIdx) continue;
    if (h === "kind" && options.kind !== undefined) continue;
    extraCols.push({ idx: c, key: h });
  }

  const entities: NewEntity2D[] = [];
  let skipped = 0;
  const totalRows = matrix.length - 1;

  for (let r = 1; r < matrix.length; r++) {
    const vals = matrix[r];
    const rawX = xIdx >= 0 ? vals[xIdx] : undefined;
    const rawY = yIdx >= 0 ? vals[yIdx] : undefined;
    if (!rawX || !rawY) {
      skipped++;
      continue;
    }
    const x = Number(rawX);
    const y = Number(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      skipped++;
      continue;
    }
    const properties: Record<string, unknown> = { kind, source: "csv-points" };
    if (zIdx >= 0) {
      const rawZ = vals[zIdx];
      if (rawZ) {
        const z = Number(rawZ);
        if (Number.isFinite(z)) properties.elevation = z;
      }
    }
    if (idIdx >= 0) properties.label = vals[idIdx] ?? "";
    for (let k = 0; k < extraCols.length; k++) {
      const col = extraCols[k];
      properties[col.key] = vals[col.idx] ?? "";
    }
    entities.push({
      id: idIdx >= 0 ? vals[idIdx] || undefined : undefined,
      type: "point",
      coords: [x, y],
      layer: options.layer,
      properties,
    });
  }
  return { entities, skipped, totalRows };
}

export function parseCsvPointsToEntities(
  text: string,
  options: CsvPointImportOptions = {},
): NewEntity2D[] {
  return parseCsvPointsWithStats(text, options).entities;
}
