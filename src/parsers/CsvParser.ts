import type { NewEntity2D } from "../core/types.js";

const POW10 = [
  1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7,
  1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
];

function sliceTrimmed(input: string, start: number, end: number): string {
  while (start < end) {
    const c = input.charCodeAt(start);
    if (c === 32 || c === 9) start++;
    else break;
  }
  while (end > start) {
    const c = input.charCodeAt(end - 1);
    if (c === 32 || c === 9) end--;
    else break;
  }
  if (start >= end) return "";
  const first = input.charCodeAt(start);
  const last = input.charCodeAt(end - 1);
  const raw = input.slice(start, end);
  if (first < 32 || first > 127 || last < 32 || last > 127) return raw.trim();
  return raw;
}

function parseFastFloat(input: string, start: number, end: number): number {
  while (start < end) {
    const c = input.charCodeAt(start);
    if (c === 32 || c === 9) start++;
    else break;
  }
  while (end > start) {
    const c = input.charCodeAt(end - 1);
    if (c === 32 || c === 9) end--;
    else break;
  }
  if (start >= end) return NaN;
  let i = start;
  let neg = false;
  let c = input.charCodeAt(i);
  if (c === 45) { neg = true; i++; }
  else if (c === 43) { i++; }
  let intVal = 0;
  let digits = 0;
  let fracDigits = 0;
  let seenDot = false;
  for (; i < end; i++) {
    c = input.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      intVal = intVal * 10 + (c - 48);
      digits++;
      if (seenDot) fracDigits++;
      if (digits > 15) return Number(input.slice(start, end).trim());
    } else if (c === 46 && !seenDot) {
      seenDot = true;
    } else {
      const s = input.slice(start, end).trim();
      return s === "" ? NaN : Number(s);
    }
  }
  if (digits === 0) return NaN;
  const val = fracDigits > 0 ? intVal / POW10[fracDigits] : intVal;
  return neg ? -val : val;
}

/** Read a single quoted field starting right after the opening quote; returns [value, nextIndex]. */
function readQuotedField(input: string, start: number, len: number): [string, number] {
  let i = start;
  let segStart = i;
  let acc = "";
  let hasEscaped = false;
  while (i < len) {
    const c = input.charCodeAt(i);
    if (c === 34) {
      if (i + 1 < len && input.charCodeAt(i + 1) === 34) {
        acc += input.slice(segStart, i) + '"';
        hasEscaped = true;
        i += 2;
        segStart = i;
      } else {
        let value: string;
        if (hasEscaped) {
          acc += input.slice(segStart, i);
          const first = acc.length > 0 ? acc.charCodeAt(0) : 0;
          const last = acc.length > 0 ? acc.charCodeAt(acc.length - 1) : 0;
          value = acc.length > 0 && (first <= 32 || first > 127 || last <= 32 || last > 127)
            ? acc.trim()
            : acc;
        } else {
          value = sliceTrimmed(input, segStart, i);
        }
        i++; // skip closing quote
        while (i < len) {
          const ch = input.charCodeAt(i);
          if (ch === 44 || ch === 10 || ch === 13) break;
          i++;
        }
        return [value, i];
      }
    } else {
      i++;
    }
  }
  const value = hasEscaped ? acc.trim() : "";
  return [value, i];
}

/** Single-pass RFC 4180 CSV row scanner reusing one field array (no generator or full matrix). */
function forEachCsvRow(text: string, onRow: (fields: string[], fieldCount: number) => void): void {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = input.length;
  const row: string[] = [];
  let colCount = 0;
  let i = 0;

  while (i < len) {
    let field: string;
    const start = i;
    let c0 = input.charCodeAt(i);
    if (c0 === 32) {
      while (i < len && input.charCodeAt(i) === 32) i++;
      c0 = i < len ? input.charCodeAt(i) : 0;
    }
    if (i < len && c0 === 34) {
      const [val, nextI] = readQuotedField(input, i + 1, len);
      field = val;
      i = nextI;
    } else {
      i = start;
      while (i < len) {
        const c = input.charCodeAt(i);
        if (c === 44 || c === 10 || c === 13) break;
        i++;
      }
      field = sliceTrimmed(input, start, i);
    }
    row[colCount++] = field;

    if (i >= len) {
      if (!(colCount === 1 && row[0] === "")) onRow(row, colCount);
      break;
    }
    const sep = input.charCodeAt(i);
    if (sep === 44) {
      i++;
      if (i === len) {
        row[colCount++] = "";
        onRow(row, colCount);
      }
    } else {
      if (sep === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) i += 2;
      else i++;
      if (!(colCount === 1 && row[0] === "")) onRow(row, colCount);
      colCount = 0;
    }
  }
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
  let headers: string[] | null = null;
  const out: Array<Record<string, string>> = [];
  forEachCsvRow(text, (vals, count) => {
    if (headers === null) {
      headers = vals.slice(0, count);
      return;
    }
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) obj[headers[c]] = c < count ? vals[c] : "";
    out.push(obj);
  });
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
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = input.length;
  if (len === 0) return { entities: [], skipped: 0, totalRows: 0 };

  // 1. Scan header row (skipping any leading blank lines)
  const headers: string[] = [];
  let i = 0;
  while (i < len) {
    headers.length = 0;
    while (i < len) {
      const start = i;
      let c0 = input.charCodeAt(i);
      if (c0 === 32) {
        while (i < len && input.charCodeAt(i) === 32) i++;
        c0 = i < len ? input.charCodeAt(i) : 0;
      }
      if (i < len && c0 === 34) {
        const [val, nextI] = readQuotedField(input, i + 1, len);
        headers.push(val);
        i = nextI;
      } else {
        i = start;
        while (i < len) {
          const c = input.charCodeAt(i);
          if (c === 44 || c === 10 || c === 13) break;
          i++;
        }
        headers.push(sliceTrimmed(input, start, i));
      }
      if (i >= len) break;
      const sep = input.charCodeAt(i);
      if (sep === 44) {
        i++;
        if (i === len) headers.push("");
      } else {
        if (sep === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) i += 2;
        else i++;
        break;
      }
    }
    if (!(headers.length === 1 && headers[0] === "")) break;
  }
  if (headers.length === 0 || (headers.length === 1 && headers[0] === "")) {
    return { entities: [], skipped: 0, totalRows: 0 };
  }

  const xColumn = options.xColumn ?? "x";
  const yColumn = options.yColumn ?? "y";
  const zColumn = options.zColumn;
  const idColumn = options.idColumn;
  const kind = options.kind ?? "sampling_point";
  const layer = options.layer;
  const hasExplicitKind = options.kind !== undefined;

  const headerCount = headers.length;
  let xIdx = -1;
  let yIdx = -1;
  let zIdx = -1;
  let idIdx = -1;
  for (let c = 0; c < headerCount; c++) {
    const h = headers[c];
    if (xIdx === -1 && h === xColumn) xIdx = c;
    if (yIdx === -1 && h === yColumn) yIdx = c;
    if (zIdx === -1 && zColumn !== undefined && h === zColumn) zIdx = c;
    if (idIdx === -1 && idColumn !== undefined && h === idColumn) idIdx = c;
  }

  // Map column index -> extra property slot (-1 if not an extra column)
  const colToExtra = new Int32Array(headerCount).fill(-1);
  const extraKeys: string[] = [];
  for (let c = 0; c < headerCount; c++) {
    const h = headers[c];
    if (c === xIdx || c === yIdx || c === zIdx || c === idIdx) continue;
    if (h === "kind" && hasExplicitKind) continue;
    colToExtra[c] = extraKeys.length;
    extraKeys.push(h);
  }
  const extraCount = extraKeys.length;
  const extraVals = new Array<string>(extraCount);

  const entities: NewEntity2D[] = [];
  let skipped = 0;
  let totalRows = 0;

  // 2. Single-pass direct data row scanner (zero per-row arrays, zero string slicing for unquoted numbers)
  while (i < len) {
    let col = 0;
    let xVal = NaN;
    let yVal = NaN;
    let zVal = NaN;
    let idVal = "";
    let singleFieldEmpty = false;
    for (let k = 0; k < extraCount; k++) extraVals[k] = "";

    while (i < len) {
      const start = i;
      let c0 = input.charCodeAt(i);
      if (c0 === 32) {
        while (i < len && input.charCodeAt(i) === 32) i++;
        c0 = i < len ? input.charCodeAt(i) : 0;
      }
      const isQuoted = i < len && c0 === 34;
      let fStr: string | undefined;
      let fEnd = start;

      if (isQuoted) {
        const [val, nextI] = readQuotedField(input, i + 1, len);
        fStr = val;
        i = nextI;
      } else {
        i = start;
        while (i < len) {
          const c = input.charCodeAt(i);
          if (c === 44 || c === 10 || c === 13) break;
          i++;
        }
        fEnd = i;
      }

      if (col === 0) {
        singleFieldEmpty = isQuoted
          ? fStr === ""
          : (fEnd === start || sliceTrimmed(input, start, fEnd) === "");
      }

      if (col === xIdx) {
        xVal = isQuoted
          ? (fStr ? Number(fStr) : NaN)
          : parseFastFloat(input, start, fEnd);
      } else if (col === yIdx) {
        yVal = isQuoted
          ? (fStr ? Number(fStr) : NaN)
          : parseFastFloat(input, start, fEnd);
      } else if (col === zIdx) {
        zVal = isQuoted
          ? (fStr ? Number(fStr) : NaN)
          : parseFastFloat(input, start, fEnd);
      } else if (col === idIdx) {
        idVal = isQuoted ? fStr! : sliceTrimmed(input, start, fEnd);
      } else if (col < headerCount) {
        const extraSlot = colToExtra[col];
        if (extraSlot >= 0) {
          extraVals[extraSlot] = isQuoted ? fStr! : sliceTrimmed(input, start, fEnd);
        }
      }
      col++;

      if (i >= len) break;
      const sep = input.charCodeAt(i);
      if (sep === 44) {
        i++;
        if (i === len) {
          col++;
          break;
        }
      } else {
        if (sep === 13 && i + 1 < len && input.charCodeAt(i + 1) === 10) i += 2;
        else i++;
        break;
      }
    }

    if (col === 1 && singleFieldEmpty) continue;
    totalRows++;
    if (!Number.isFinite(xVal) || !Number.isFinite(yVal)) {
      skipped++;
      continue;
    }

    const properties: Record<string, unknown> = { kind, source: "csv-points" };
    if (zIdx >= 0 && Number.isFinite(zVal)) properties.elevation = zVal;
    if (idIdx >= 0) properties.label = idVal;
    for (let k = 0; k < extraCount; k++) {
      properties[extraKeys[k]] = extraVals[k];
    }
    entities.push({
      id: idIdx >= 0 ? idVal || undefined : undefined,
      type: "point",
      coords: [xVal, yVal],
      layer,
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
