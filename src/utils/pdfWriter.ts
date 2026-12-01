import { deflateSync } from "node:zlib";

export interface PdfSheetSpec {
  widthPt: number;
  heightPt: number;
  label: string;
}

const MM_TO_PT = 72 / 25.4;

const STANDARD_SHEETS_MM: Record<string, [number, number]> = {
  A0: [841, 1189],
  A1: [594, 841],
  A2: [420, 594],
  A3: [297, 420],
  A4: [210, 297],
  A5: [148, 210],
  LETTER: [215.9, 279.4],
  LEGAL: [215.9, 355.6],
  TABLOID: [279.4, 431.8],
  "ANSI A": [215.9, 279.4],
  "ANSI B": [279.4, 431.8],
  "ANSI C": [431.8, 558.8],
  "ANSI D": [558.8, 863.6],
  "ANSI E": [863.6, 1117.6],
};

/**
 * Resolve a paper size string (e.g. "A3", "A4", "A3-landscape", "A4 portrait", "Letter")
 * into exact PDF MediaBox dimensions in points (1 pt = 1/72 in).
 */
export function resolveSheetMediaBox(sheetSize?: string): PdfSheetSpec {
  const raw = (sheetSize ?? "A4").trim();
  const upper = raw.toUpperCase();
  const explicitLandscape = /LANDSCAPE|[_-]L$/.test(upper);
  const explicitPortrait = /PORTRAIT|[_-]P$/.test(upper);

  const cleaned = upper
    .replace(/[_-]?(LANDSCAPE|PORTRAIT)$/i, "")
    .replace(/[_-][LP]$/i, "")
    .trim();

  let mmW = 210;
  let mmH = 297;
  let matchedKey = "A4";

  for (const [key, dims] of Object.entries(STANDARD_SHEETS_MM)) {
    if (cleaned === key || cleaned.startsWith(`${key} `) || cleaned.startsWith(`${key}-`)) {
      mmW = dims[0];
      mmH = dims[1];
      matchedKey = key;
      break;
    }
  }

  // Default engineering drawing convention: A0-A3 & ANSI B-E default to landscape unless portrait specified;
  // A4, A5, Letter, Legal, ANSI A default to portrait unless landscape specified.
  const defaultLandscape =
    matchedKey === "A0" ||
    matchedKey === "A1" ||
    matchedKey === "A2" ||
    matchedKey === "A3" ||
    matchedKey === "TABLOID" ||
    matchedKey === "ANSI B" ||
    matchedKey === "ANSI C" ||
    matchedKey === "ANSI D" ||
    matchedKey === "ANSI E";

  const isLandscape = explicitLandscape ? true : explicitPortrait ? false : defaultLandscape;

  const finalMmW = isLandscape ? Math.max(mmW, mmH) : Math.min(mmW, mmH);
  const finalMmH = isLandscape ? Math.min(mmW, mmH) : Math.max(mmW, mmH);

  return {
    widthPt: Math.round(finalMmW * MM_TO_PT),
    heightPt: Math.round(finalMmH * MM_TO_PT),
    label: raw || "A4",
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function encodePdfUtf16Hex(value: string): string {
  // PDF UTF-16BE string with BOM FEFF
  const bytes: number[] = [0xfe, 0xff];
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    bytes.push((code >> 8) & 0xff, code & 0xff);
  }
  return `<${Buffer.from(bytes).toString("hex").toUpperCase()}>`;
}

function extractSvgParts(svg: string): { viewBox: string; inner: string } {
  const vbMatch = svg.match(/viewBox\s*=\s*["']([^"']+)["']/i);
  const viewBox = vbMatch ? vbMatch[1].trim() : "0 0 100 100";
  const openEnd = svg.indexOf(">");
  const closeStart = svg.lastIndexOf("</svg>");
  if (openEnd >= 0 && closeStart > openEnd) {
    return { viewBox, inner: svg.slice(openEnd + 1, closeStart) };
  }
  return { viewBox, inner: "" };
}

function composeSheetSvg(options: {
  title: string;
  svg: string;
  sheet: PdfSheetSpec;
  summaryLines?: string[];
  pixelWidth: number;
  pixelHeight: number;
}): string {
  const { title, svg, sheet, summaryLines = [], pixelWidth: W, pixelHeight: H } = options;
  const { viewBox, inner } = extractSvgParts(svg);

  const margin = Math.round(Math.min(W, H) * 0.035);
  const footerLines = [title, ...summaryLines.filter((l) => l.trim().length > 0)];
  const fontSizeTitle = Math.max(18, Math.round(Math.min(W, H) * 0.02));
  const fontSizeSub = Math.max(13, Math.round(fontSizeTitle * 0.72));
  const lineGap = Math.round(fontSizeSub * 1.45);
  const footerHeight = Math.max(54, Math.round(fontSizeTitle * 1.8 + Math.max(0, footerLines.length - 1) * lineGap + 18));

  const frameX = margin;
  const frameY = margin;
  const frameW = W - margin * 2;
  const frameH = H - margin * 2;

  const contentX = frameX + 12;
  const contentY = frameY + 12;
  const contentW = Math.max(10, frameW - 24);
  const contentH = Math.max(10, frameH - footerHeight - 20);

  const footerTop = frameY + frameH - footerHeight;
  const fontFamily = "Microsoft YaHei, SimHei, PingFang SC, Noto Sans CJK SC, Arial, sans-serif";

  const footerTextElements: string[] = [];
  footerTextElements.push(
    `<text x="${frameX + 16}" y="${footerTop + fontSizeTitle + 8}" font-family="${fontFamily}" font-size="${fontSizeTitle}" font-weight="bold" fill="#111111">${escapeXml(title)}</text>`,
  );
  footerTextElements.push(
    `<text x="${frameX + frameW - 16}" y="${footerTop + fontSizeTitle + 8}" text-anchor="end" font-family="${fontFamily}" font-size="${fontSizeSub}" fill="#333333">${escapeXml(sheet.label)} (${sheet.widthPt} x ${sheet.heightPt} pt)</text>`,
  );

  let yCursor = footerTop + fontSizeTitle + 8 + lineGap;
  for (const line of summaryLines.filter((l) => l.trim().length > 0)) {
    footerTextElements.push(
      `<text x="${frameX + 16}" y="${yCursor}" font-family="${fontFamily}" font-size="${fontSizeSub}" fill="#444444">${escapeXml(line)}</text>`,
    );
    yCursor += lineGap;
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `  <rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`,
    `  <rect x="${frameX}" y="${frameY}" width="${frameW}" height="${frameH}" fill="#ffffff" stroke="#222222" stroke-width="2"/>`,
    `  <line x1="${frameX}" y1="${footerTop}" x2="${frameX + frameW}" y2="${footerTop}" stroke="#222222" stroke-width="1.5"/>`,
    `  <svg x="${contentX}" y="${contentY}" width="${contentW}" height="${contentH}" viewBox="${escapeXml(viewBox)}" preserveAspectRatio="xMidYMid meet">`,
    `    ${inner}`,
    `  </svg>`,
    ...footerTextElements.map((el) => `  ${el}`),
    `</svg>`,
  ].join("\n");
}

/**
 * Build a structurally valid PDF 1.4 buffer with:
 * - Exact MediaBox matching the requested sheetSize (A0/A1/A2/A3/A4/Letter, landscape/portrait)
 * - High-resolution lossless FlateDecode RGB image XObject rendered from SVG via sharp
 *   (full fidelity for all geometry, annotations, symbols, and CJK text)
 * - Vector sheet frame and UTF-16BE Info metadata
 * - Dynamically computed exact UTF-8/binary byte offsets for xref and startxref
 */
export async function buildPdfFromSvg(options: {
  title: string;
  svg: string;
  sheetSize?: string;
  summaryLines?: string[];
}): Promise<Buffer> {
  const sheet = resolveSheetMediaBox(options.sheetSize);
  const maxDimPx = 1600;
  const aspect = sheet.widthPt / sheet.heightPt;
  const pixelWidth = aspect >= 1 ? maxDimPx : Math.max(400, Math.round(maxDimPx * aspect));
  const pixelHeight = aspect >= 1 ? Math.max(400, Math.round(maxDimPx / aspect)) : maxDimPx;

  const sheetSvg = composeSheetSvg({
    title: options.title,
    svg: options.svg,
    sheet,
    summaryLines: options.summaryLines,
    pixelWidth,
    pixelHeight,
  });

  const sharp = (await import("sharp")).default;
  const rendered = await sharp(Buffer.from(sheetSvg, "utf8"), { density: 150 })
    .resize(pixelWidth, pixelHeight, {
      fit: "contain",
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const imgW = rendered.info.width;
  const imgH = rendered.info.height;
  const compressedImage = deflateSync(rendered.data, { level: 6 });

  const contentStreamText = [
    "q",
    `${sheet.widthPt} 0 0 ${sheet.heightPt} 0 0 cm`,
    "/Im1 Do",
    "Q",
    "0.5 w 0 0 0 RG",
    `12 12 ${Math.max(1, sheet.widthPt - 24)} ${Math.max(1, sheet.heightPt - 24)} re S`,
  ].join("\n");
  const contentStreamBuf = Buffer.from(contentStreamText, "utf8");

  const chunks: Buffer[] = [];
  let offset = 0;
  const pushBuf = (buf: Buffer) => {
    chunks.push(buf);
    offset += buf.byteLength;
  };
  const pushStr = (str: string) => {
    pushBuf(Buffer.from(str, "utf8"));
  };

  // PDF 1.4 header + binary marker comment
  pushBuf(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const objectOffsets: number[] = [0]; // index 0 unused; 1-based object numbers

  const writeObject = (id: number, body: string | Buffer[]) => {
    objectOffsets[id] = offset;
    pushStr(`${id} 0 obj\n`);
    if (typeof body === "string") {
      pushStr(body);
    } else {
      for (const part of body) {
        pushBuf(part);
      }
    }
    pushStr("\nendobj\n");
  };

  // 1: Catalog
  writeObject(1, "<< /Type /Catalog /Pages 2 0 R >>");

  // 2: Pages
  writeObject(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");

  // 3: Page
  writeObject(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${sheet.widthPt} ${sheet.heightPt}] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>`,
  );

  // 4: Page content stream
  writeObject(4, [
    Buffer.from(`<< /Length ${contentStreamBuf.byteLength} >>\nstream\n`, "utf8"),
    contentStreamBuf,
    Buffer.from("\nendstream", "utf8"),
  ]);

  // 5: Image XObject (lossless FlateDecode RGB)
  writeObject(5, [
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressedImage.byteLength} >>\nstream\n`,
      "utf8",
    ),
    compressedImage,
    Buffer.from("\nendstream", "utf8"),
  ]);

  // 6: Info dictionary with UTF-16BE title
  writeObject(
    6,
    `<< /Title ${encodePdfUtf16Hex(options.title)} /Producer (cad-mcp-server) /Creator (cad-mcp-server) >>`,
  );

  const objectCount = objectOffsets.length; // 7 (0..6)
  const xrefOffset = offset;
  pushStr(`xref\n0 ${objectCount}\n`);
  pushStr("0000000000 65535 f \n");
  for (let i = 1; i < objectCount; i++) {
    const entry = `${String(objectOffsets[i]).padStart(10, "0")} 00000 n \n`;
    pushStr(entry);
  }

  pushStr(
    `trailer\n<< /Size ${objectCount} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return Buffer.concat(chunks);
}
