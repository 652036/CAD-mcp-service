import { promisify } from "node:util";
import { deflate } from "node:zlib";
import { escapeXml, FONT_FAMILY } from "./common.js";
import { TABLE_RENDER_LIMITS } from "./tableLimits.js";

export const MAX_PDF_SVG_BYTES = TABLE_RENDER_LIMITS.maxSvgBytes;
export const MAX_PDF_SHEET_SVG_HEADROOM_BYTES = 64 * 1024;
export const MAX_PDF_SHEET_SVG_BYTES = MAX_PDF_SVG_BYTES + MAX_PDF_SHEET_SVG_HEADROOM_BYTES;

export function assertPdfSvgByteBudget(
  svg: string,
  maxBytes = MAX_PDF_SVG_BYTES,
  label = "SVG input",
): number {
  const bytes = Buffer.byteLength(svg, "utf8");
  if (bytes > maxBytes) {
    throw new Error(
      `PDF export aborted: ${label} size (${bytes} bytes) exceeds maximum allowed SVG budget (${maxBytes} bytes).`,
    );
  }
  return bytes;
}

export interface PdfSheetSpec {
  widthPt: number;
  heightPt: number;
  label: string;
}

const MM_TO_PT = 72 / 25.4;
const deflateAsync = promisify(deflate);

/** [widthMm, heightMm, defaultLandscape] */
const STANDARD_SHEETS: Record<string, readonly [number, number, boolean]> = {
  A0: [841, 1189, true], A1: [594, 841, true], A2: [420, 594, true],
  A3: [297, 420, true], A4: [210, 297, false], A5: [148, 210, false],
  LETTER: [215.9, 279.4, false], LEGAL: [215.9, 355.6, false], TABLOID: [279.4, 431.8, true],
  "ANSI A": [215.9, 279.4, false], "ANSI B": [279.4, 431.8, true], "ANSI C": [431.8, 558.8, true],
  "ANSI D": [558.8, 863.6, true], "ANSI E": [863.6, 1117.6, true],
};

/** Resolve paper size (e.g. "A3", "A4-landscape", "Letter") to PDF MediaBox points (1 pt = 1/72 in). */
export function resolveSheetMediaBox(sheetSize?: string): PdfSheetSpec {
  const raw = (sheetSize ?? "A4").trim();
  const upper = raw.toUpperCase();
  const cleaned = upper.replace(/(?:[_-]?(?:LANDSCAPE|PORTRAIT)|[_-][LP])$/i, "").trim();
  const match = Object.entries(STANDARD_SHEETS).find(
    ([k]) => cleaned === k || cleaned.startsWith(`${k} `) || cleaned.startsWith(`${k}-`),
  );
  const [mmW, mmH, defLandscape] = match?.[1] ?? STANDARD_SHEETS.A4;
  const isLandscape = /LANDSCAPE|[_-]L$/.test(upper) ? true : /PORTRAIT|[_-]P$/.test(upper) ? false : defLandscape;
  const [finalW, finalH] = isLandscape ? [Math.max(mmW, mmH), Math.min(mmW, mmH)] : [Math.min(mmW, mmH), Math.max(mmW, mmH)];
  return { widthPt: Math.round(finalW * MM_TO_PT), heightPt: Math.round(finalH * MM_TO_PT), label: raw || "A4" };
}

function encodePdfUtf16Hex(value: string): string {
  const buf = Buffer.alloc(2 + value.length * 2);
  buf[0] = 0xfe;
  buf[1] = 0xff;
  for (let i = 0; i < value.length; i++) buf.writeUInt16BE(value.charCodeAt(i), 2 + i * 2);
  return `<${buf.toString("hex").toUpperCase()}>`;
}

function composeSheetSvg(
  title: string, svg: string, sheet: PdfSheetSpec, summaryLines: string[], W: number, H: number,
): string {
  const viewBox = svg.match(/viewBox\s*=\s*["']([^"']+)["']/i)?.[1].trim() ?? "0 0 100 100";
  const openEnd = svg.indexOf(">"), closeStart = svg.lastIndexOf("</svg>");
  const inner = openEnd >= 0 && closeStart > openEnd ? svg.slice(openEnd + 1, closeStart) : "";
  const summary = summaryLines.filter((l) => l.trim().length > 0);
  const margin = Math.round(Math.min(W, H) * 0.035);
  const fsTitle = Math.max(18, Math.round(Math.min(W, H) * 0.02));
  const fsSub = Math.max(13, Math.round(fsTitle * 0.72));
  const lineGap = Math.round(fsSub * 1.45);
  const footerH = Math.max(54, Math.round(fsTitle * 1.8 + summary.length * lineGap + 18));
  const frameW = W - margin * 2, frameH = H - margin * 2;
  const footerTop = margin + frameH - footerH, titleY = footerTop + fsTitle + 8;

  const textEl = (x: number, y: number, fs: number, fill: string, txt: string, extra = "") =>
    `  <text x="${x}" y="${y}" font-family="${FONT_FAMILY}" font-size="${fs}" fill="${fill}"${extra}>${escapeXml(txt)}</text>`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`,
    `  <rect x="${margin}" y="${margin}" width="${frameW}" height="${frameH}" fill="#ffffff" stroke="#222222" stroke-width="2"/>`,
    `  <line x1="${margin}" y1="${footerTop}" x2="${margin + frameW}" y2="${footerTop}" stroke="#222222" stroke-width="1.5"/>`,
    `  <svg x="${margin + 12}" y="${margin + 12}" width="${Math.max(10, frameW - 24)}" height="${Math.max(10, frameH - footerH - 20)}" viewBox="${escapeXml(viewBox)}" preserveAspectRatio="xMidYMid meet">`,
    `    ${inner}`,
    `  </svg>`,
    textEl(margin + 16, titleY, fsTitle, "#111111", title, ' font-weight="bold"'),
    textEl(margin + frameW - 16, titleY, fsSub, "#333333", `${sheet.label} (${sheet.widthPt} x ${sheet.heightPt} pt)`, ' text-anchor="end"'),
    ...summary.map((line, i) => textEl(margin + 16, titleY + (i + 1) * lineGap, fsSub, "#444444", line)),
    `</svg>`,
  ].join("\n");
}

/** Build a valid PDF 1.4 buffer with exact MediaBox, FlateDecode RGB XObject, UTF-16BE title, and exact xref. */
export async function buildPdfFromSvg(options: {
  title: string; svg: string; sheetSize?: string; summaryLines?: string[];
}): Promise<Buffer> {
  assertPdfSvgByteBudget(options.svg, MAX_PDF_SVG_BYTES, "SVG input");

  const sheet = resolveSheetMediaBox(options.sheetSize);
  const maxDim = 1600, aspect = sheet.widthPt / sheet.heightPt;
  const pxW = aspect >= 1 ? maxDim : Math.max(400, Math.round(maxDim * aspect));
  const pxH = aspect >= 1 ? Math.max(400, Math.round(maxDim / aspect)) : maxDim;

  const sheetSvg = composeSheetSvg(options.title, options.svg, sheet, options.summaryLines ?? [], pxW, pxH);
  assertPdfSvgByteBudget(sheetSvg, MAX_PDF_SHEET_SVG_BYTES, "composed sheet SVG");
  const sharp = (await import("sharp")).default;
  const white = { r: 255, g: 255, b: 255 };
  const rendered = await sharp(Buffer.from(sheetSvg, "utf8"), { density: 150 })
    .resize(pxW, pxH, { fit: "contain", background: { ...white, alpha: 1 } })
    .flatten({ background: white })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const compressedImage = await deflateAsync(rendered.data, { level: 6 });
  const contentStream = Buffer.from(
    `q\n${sheet.widthPt} 0 0 ${sheet.heightPt} 0 0 cm\n/Im1 Do\nQ\n0.5 w 0 0 0 RG\n12 12 ${Math.max(1, sheet.widthPt - 24)} ${Math.max(1, sheet.heightPt - 24)} re S`,
    "utf8",
  );

  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (part: string | Buffer) => {
    const buf = typeof part === "string" ? Buffer.from(part, "utf8") : part;
    chunks.push(buf);
    offset += buf.byteLength;
  };
  const offsets = [0];
  const writeObj = (id: number, ...parts: Array<string | Buffer>) => {
    offsets[id] = offset;
    push(`${id} 0 obj\n`);
    for (const p of parts) push(p);
    push("\nendobj\n");
  };

  push(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  writeObj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  writeObj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${sheet.widthPt} ${sheet.heightPt}] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>`);
  writeObj(4, `<< /Length ${contentStream.byteLength} >>\nstream\n`, contentStream, "\nendstream");
  writeObj(
    5,
    `<< /Type /XObject /Subtype /Image /Width ${rendered.info.width} /Height ${rendered.info.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressedImage.byteLength} >>\nstream\n`,
    compressedImage,
    "\nendstream",
  );
  writeObj(6, `<< /Title ${encodePdfUtf16Hex(options.title)} /Producer (cad-mcp-server) /Creator (cad-mcp-server) >>`);

  const xrefOffset = offset;
  const xrefEntries = offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${xrefEntries}trailer\n<< /Size ${offsets.length} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}
