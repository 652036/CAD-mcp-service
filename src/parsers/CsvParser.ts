import type { NewEntity2D } from "../core/types.js";

function parseCsvMatrix(text: string): string[][] {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  const pushRow = () => {
    row.push(cell);
    const isCompletelyEmpty =
      row.length === 1 && row[0].trim() === "";
    if (!isCompletelyEmpty) {
      rows.push(row.map((value) => value.trim()));
    }
    row = [];
    cell = "";
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.trim() === "") {
      cell = "";
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\r") {
      if (next === "\n") {
        i++;
      }
      pushRow();
      continue;
    }
    if (ch === "\n") {
      pushRow();
      continue;
    }
    cell += ch;
  }

  if (row.length > 0 || cell.trim() !== "") {
    pushRow();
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
  if (matrix.length === 0) {
    return [];
  }
  const headers = matrix[0];
  return matrix.slice(1).map((values) => {
    const row: Record<string, string> = {};
    headers.forEach((header, index) => {
      row[header] = values[index] ?? "";
    });
    return row;
  });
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
  const rows = parseCsvRows(text);
  const xColumn = options.xColumn ?? "x";
  const yColumn = options.yColumn ?? "y";
  const zColumn = options.zColumn;
  const idColumn = options.idColumn;
  const kind = options.kind ?? "sampling_point";

  const entities: NewEntity2D[] = [];
  let skipped = 0;

  for (const row of rows) {
    const rawX = row[xColumn];
    const rawY = row[yColumn];
    if (
      rawX === undefined ||
      rawX.trim() === "" ||
      rawY === undefined ||
      rawY.trim() === ""
    ) {
      skipped++;
      continue;
    }
    const x = Number(rawX);
    const y = Number(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      skipped++;
      continue;
    }

    const properties: Record<string, unknown> = {
      kind,
      source: "csv-points",
    };
    Object.entries(row).forEach(([key, value]) => {
      if (key === xColumn || key === yColumn) {
        return;
      }
      if (zColumn && key === zColumn) {
        if (value.trim() === "") {
          return;
        }
        const z = Number(value);
        if (Number.isFinite(z)) {
          properties.elevation = z;
        }
        return;
      }
      if (idColumn && key === idColumn) {
        properties.label = value;
        return;
      }
      if (key === "kind" && options.kind !== undefined) {
        return;
      }
      properties[key] = value;
    });

    entities.push({
      id: idColumn ? row[idColumn]?.trim() || undefined : undefined,
      type: "point",
      coords: [x, y],
      layer: options.layer,
      properties,
    } satisfies NewEntity2D);
  }

  return {
    entities,
    skipped,
    totalRows: rows.length,
  };
}

export function parseCsvPointsToEntities(
  text: string,
  options: CsvPointImportOptions = {},
): NewEntity2D[] {
  return parseCsvPointsWithStats(text, options).entities;
}
