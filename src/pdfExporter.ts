import type { PdfExportOptions, PdfPageSize } from './types';

export interface RenderedPdfPage {
  jpegBytes: Uint8Array;
  pixelWidth: number;
  pixelHeight: number;
}

const PAGE_DIMS_PT: Record<Exclude<PdfPageSize, 'auto'>, { width: number; height: number }> = {
  a4: { width: 595, height: 842 },
  letter: { width: 612, height: 792 },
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

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function dataUrlToUint8Array(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const base64 = (comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl).replace(/[\s=]/g, '');
  const outLen = Math.floor((base64.length * 3) / 4);
  const bytes = new Uint8Array(outLen);
  let byteIdx = 0;

  for (let i = 0; i < base64.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(base64[i] ?? 'A');
    const c1 = BASE64_ALPHABET.indexOf(base64[i + 1] ?? 'A');
    const c2 = i + 2 < base64.length ? BASE64_ALPHABET.indexOf(base64[i + 2]) : 0;
    const c3 = i + 3 < base64.length ? BASE64_ALPHABET.indexOf(base64[i + 3]) : 0;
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
    throw new Error('Tidak ada halaman untuk diekspor ke PDF');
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
