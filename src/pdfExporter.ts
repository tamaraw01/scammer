import type { ExportLayoutOptions, PdfExportOptions, PdfPageSize } from './types';

export interface RenderedPdfPage {
  jpegBytes: Uint8Array;
  pixelWidth: number;
  pixelHeight: number;
}

export interface ExportSheetLayout {
  sheetWidthPt: number;
  sheetHeightPt: number;
  sheetWidthPx: number;
  sheetHeightPx: number;
  drawX: number;
  drawY: number;
  drawWidth: number;
  drawHeight: number;
  isIdentity: boolean;
}

const PAGE_DIMS_PT: Record<Exclude<PdfPageSize, 'auto'>, { width: number; height: number }> = {
  a4: { width: 595, height: 842 },
  f4: { width: 610, height: 935 },
  letter: { width: 612, height: 792 },
  legal: { width: 612, height: 1008 },
  a3: { width: 842, height: 1191 },
  a5: { width: 420, height: 595 },
  a6: { width: 298, height: 420 },
  b5: { width: 499, height: 709 },
  executive: { width: 522, height: 756 },
  photo_4x6: { width: 288, height: 432 },
  square: { width: 600, height: 600 },
};

export function resolvePdfPageDimensions(
  pixelWidth: number,
  pixelHeight: number,
  options: Pick<PdfExportOptions, 'pageSize' | 'orientation'>,
): { pageWidth: number; pageHeight: number } {
  const safeW = Math.max(1, pixelWidth);
  const safeH = Math.max(1, pixelHeight);
  const isImageLandscape = safeW > safeH;

  if (options.pageSize === 'auto') {
    const pxToPt = 72 / 150;
    const baseW = Math.max(144, Math.round(safeW * pxToPt));
    const baseH = Math.max(144, Math.round(safeH * pxToPt));
    if (options.orientation === 'portrait' && baseW > baseH) {
      return { pageWidth: baseH, pageHeight: baseW };
    }
    if (options.orientation === 'landscape' && baseH > baseW) {
      return { pageWidth: baseH, pageHeight: baseW };
    }
    return { pageWidth: baseW, pageHeight: baseH };
  }

  const base = PAGE_DIMS_PT[options.pageSize];
  const useLandscape =
    options.orientation === 'landscape' || (options.orientation === 'auto' && isImageLandscape);
  return useLandscape
    ? { pageWidth: base.height, pageHeight: base.width }
    : { pageWidth: base.width, pageHeight: base.height };
}

/**
 * Computes pixel and point sheet geometry shared identically by PDF, raster exports, and live previews.
 */
export function computeExportSheetLayout(
  contentWidth: number,
  contentHeight: number,
  options: ExportLayoutOptions,
  targetMaxDim: number,
): ExportSheetLayout {
  const safeW = Math.max(1, contentWidth);
  const safeH = Math.max(1, contentHeight);
  const safeMaxDim = Math.max(64, targetMaxDim);
  const marginPt = Math.max(0, options.marginPt);
  const { pageWidth: sheetWidthPt, pageHeight: sheetHeightPt } = resolvePdfPageDimensions(
    safeW,
    safeH,
    options,
  );

  const orientMatches =
    options.orientation === 'auto' ||
    (options.orientation === 'portrait' && safeH >= safeW) ||
    (options.orientation === 'landscape' && safeW >= safeH);
  const isIdentity = options.pageSize === 'auto' && marginPt === 0 && orientMatches;

  if (isIdentity) {
    const capScale = Math.min(1, safeMaxDim / Math.max(safeW, safeH));
    const outW = Math.max(1, Math.round(safeW * capScale));
    const outH = Math.max(1, Math.round(safeH * capScale));
    return {
      sheetWidthPt,
      sheetHeightPt,
      sheetWidthPx: outW,
      sheetHeightPx: outH,
      drawX: 0,
      drawY: 0,
      drawWidth: outW,
      drawHeight: outH,
      isIdentity: true,
    };
  }

  const availWPt = Math.max(36, sheetWidthPt - marginPt * 2);
  const availHPt = Math.max(36, sheetHeightPt - marginPt * 2);
  const fitScalePt = Math.min(availWPt / safeW, availHPt / safeH);
  const drawWPt = safeW * fitScalePt;
  const drawHPt = safeH * fitScalePt;
  const drawXPt = marginPt + (availWPt - drawWPt) * 0.5;
  const drawYPt = marginPt + (availHPt - drawHPt) * 0.5;

  const maxSheetPt = Math.max(sheetWidthPt, sheetHeightPt);
  const pxPerPt =
    options.pageSize === 'auto'
      ? Math.min(
          safeMaxDim / maxSheetPt,
          Math.max(safeW / Math.max(1, drawWPt), safeH / Math.max(1, drawHPt)),
        )
      : safeMaxDim / maxSheetPt;

  return {
    sheetWidthPt,
    sheetHeightPt,
    sheetWidthPx: Math.max(1, Math.round(sheetWidthPt * pxPerPt)),
    sheetHeightPx: Math.max(1, Math.round(sheetHeightPt * pxPerPt)),
    drawX: Math.max(0, Math.round(drawXPt * pxPerPt)),
    drawY: Math.max(0, Math.round(drawYPt * pxPerPt)),
    drawWidth: Math.max(1, Math.round(drawWPt * pxPerPt)),
    drawHeight: Math.max(1, Math.round(drawHPt * pxPerPt)),
    isIdentity: false,
  };
}

const BASE64_LUT = (() => {
  const lut = new Int8Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i++) {
    lut[alphabet.charCodeAt(i)] = i;
  }
  return lut;
})();

export function dataUrlToUint8Array(dataUrl: string): Uint8Array<ArrayBuffer> {
  const comma = dataUrl.indexOf(',');
  const base64 = (comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl).replace(/[\s=]/g, '');
  const outLen = Math.floor((base64.length * 3) / 4);
  const bytes = new Uint8Array(outLen);
  let byteIdx = 0;

  for (let i = 0; i < base64.length; i += 4) {
    const code0 = base64.charCodeAt(i);
    const code1 = base64.charCodeAt(i + 1);
    const code2 = i + 2 < base64.length ? base64.charCodeAt(i + 2) : 65;
    const code3 = i + 3 < base64.length ? base64.charCodeAt(i + 3) : 65;
    const c0 = code0 < 128 && BASE64_LUT[code0] >= 0 ? BASE64_LUT[code0] : 0;
    const c1 = code1 < 128 && BASE64_LUT[code1] >= 0 ? BASE64_LUT[code1] : 0;
    const c2 = code2 < 128 && BASE64_LUT[code2] >= 0 ? BASE64_LUT[code2] : 0;
    const c3 = code3 < 128 && BASE64_LUT[code3] >= 0 ? BASE64_LUT[code3] : 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (byteIdx < outLen) bytes[byteIdx++] = (triple >> 16) & 0xff;
    if (byteIdx < outLen) bytes[byteIdx++] = (triple >> 8) & 0xff;
    if (byteIdx < outLen) bytes[byteIdx++] = triple & 0xff;
  }
  return bytes;
}

// Assemble a PDF 1.4 binary with JPEG DCTDecode image XObjects and bottom-up page coordinates.
export function exportPagesToPdf(pages: RenderedPdfPage[], options: PdfExportOptions): Uint8Array {
  if (pages.length === 0) {
    throw new Error('No pages to export to PDF.');
  }

  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let bytePos = 0;

  const pushBytes = (bytes: Uint8Array) => {
    chunks.push(bytes);
    bytePos += bytes.length;
  };
  const pushText = (text: string) => pushBytes(enc.encode(text));

  pushText('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  const pageCount = pages.length;
  const pageIds: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageIds.push(3 + i * 3);
  }

  offsets[1] = bytePos;
  pushText('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  offsets[2] = bytePos;
  pushText(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`);

  const margin = Math.max(0, options.marginPt);

  for (let i = 0; i < pageCount; i++) {
    const page = pages[i];
    const pageObjId = 3 + i * 3;
    const contentObjId = pageObjId + 1;
    const imageObjId = pageObjId + 2;
    const imgName = `Im${i + 1}`;

    const { pageWidth, pageHeight } = resolvePdfPageDimensions(page.pixelWidth, page.pixelHeight, options);
    const availW = Math.max(36, pageWidth - margin * 2);
    const availH = Math.max(36, pageHeight - margin * 2);
    const scale = Math.min(availW / page.pixelWidth, availH / page.pixelHeight);
    const drawW = page.pixelWidth * scale;
    const drawH = page.pixelHeight * scale;
    const drawX = margin + (availW - drawW) * 0.5;
    // PDF coordinate origin is at the bottom-left corner of the MediaBox.
    const drawY = margin + (availH - drawH) * 0.5;

    const contentStream = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm\n/${imgName} Do\nQ\n`;
    const contentBytes = enc.encode(contentStream);

    offsets[pageObjId] = bytePos;
    pushText(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /${imgName} ${imageObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );

    offsets[contentObjId] = bytePos;
    pushText(`${contentObjId} 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushText('endstream\nendobj\n');

    offsets[imageObjId] = bytePos;
    pushText(
      `${imageObjId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${page.pixelWidth} /Height ${page.pixelHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpegBytes.length} >>\nstream\n`,
    );
    pushBytes(page.jpegBytes);
    pushText('\nendstream\nendobj\n');
  }

  const totalObjects = 2 + pageCount * 3;
  const xrefPos = bytePos;
  pushText(`xref\n0 ${totalObjects + 1}\n`);
  pushText('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjects; id++) {
    const off = String(offsets[id]).padStart(10, '0');
    pushText(`${off} 00000 n \n`);
  }
  pushText(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  const out = new Uint8Array(bytePos);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.length;
  }
  return out;
}
