import { describe, expect, it } from 'vitest';
import {
  computeExportSheetLayout,
  dataUrlToUint8Array,
  exportPagesToPdf,
  resolvePdfPageDimensions,
} from '../src/pdfExporter';
import { DEFAULT_PDF_OPTIONS, type PdfPageSize } from '../src/types';

describe('pdfExporter', () => {
  it('defaults to Original page size and 0 pt margin', () => {
    expect(DEFAULT_PDF_OPTIONS.pageSize).toBe('auto');
    expect(DEFAULT_PDF_OPTIONS.orientation).toBe('auto');
    expect(DEFAULT_PDF_OPTIONS.marginPt).toBe(0);
  });

  it('resolves Original, A4, F4, Legal, Letter, and expanded paper sizes accurately', () => {
    expect(resolvePdfPageDimensions(1500, 1000, { pageSize: 'auto', orientation: 'auto' })).toEqual({
      pageWidth: 720,
      pageHeight: 480,
    });
    expect(resolvePdfPageDimensions(800, 1200, { pageSize: 'a4', orientation: 'auto' })).toEqual({
      pageWidth: 595,
      pageHeight: 842,
    });
    expect(resolvePdfPageDimensions(1200, 800, { pageSize: 'a4', orientation: 'auto' })).toEqual({
      pageWidth: 842,
      pageHeight: 595,
    });
    expect(resolvePdfPageDimensions(800, 1200, { pageSize: 'letter', orientation: 'landscape' })).toEqual({
      pageWidth: 792,
      pageHeight: 612,
    });

    const expandedCases: Array<[PdfPageSize, number, number]> = [
      ['f4', 610, 935],
      ['legal', 612, 1008],
      ['a3', 842, 1191],
      ['a5', 420, 595],
      ['a6', 298, 420],
      ['b5', 499, 709],
      ['executive', 522, 756],
      ['photo_4x6', 288, 432],
      ['square', 600, 600],
    ];
    for (const [pageSize, width, height] of expandedCases) {
      expect(resolvePdfPageDimensions(800, 1200, { pageSize, orientation: 'portrait' })).toEqual({
        pageWidth: width,
        pageHeight: height,
      });
    }
  });

  it('computes identity and framed sheet layouts cleanly across formats', () => {
    const identity = computeExportSheetLayout(
      800,
      1100,
      { pageSize: 'auto', orientation: 'auto', marginPt: 0 },
      1800,
    );
    expect(identity.isIdentity).toBe(true);
    expect(identity.sheetWidthPx).toBe(800);
    expect(identity.sheetHeightPx).toBe(1100);
    expect(identity.drawX).toBe(0);
    expect(identity.drawY).toBe(0);

    const a4Framed = computeExportSheetLayout(
      800,
      1100,
      { pageSize: 'a4', orientation: 'portrait', marginPt: 36 },
      1800,
    );
    expect(a4Framed.isIdentity).toBe(false);
    expect(a4Framed.sheetHeightPx).toBe(1800);
    expect(a4Framed.sheetWidthPx).toBe(Math.round((595 / 842) * 1800));
    // Content is centered inside the margin box, so the top offset exceeds the 36 pt margin alone.
    const marginPx = Math.round((36 / 842) * 1800);
    expect(a4Framed.drawY).toBeGreaterThan(marginPx);
    expect(a4Framed.drawY + a4Framed.drawHeight).toBeLessThanOrEqual(1800 - marginPx);
    expect(a4Framed.drawX).toBeGreaterThan(0);

    const forcedLandscape = computeExportSheetLayout(
      800,
      1200,
      { pageSize: 'auto', orientation: 'landscape', marginPt: 0 },
      1800,
    );
    expect(forcedLandscape.isIdentity).toBe(false);
    expect(forcedLandscape.sheetWidthPx).toBeGreaterThan(forcedLandscape.sheetHeightPx);
  });

  it('builds a valid multi-page PDF 1.4 byte stream with accurate xref offsets', () => {
    const fakeJpeg1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const fakeJpeg2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x12, 0xff, 0xd9]);

    const pdf = exportPagesToPdf(
      [
        { jpegBytes: fakeJpeg1, pixelWidth: 800, pixelHeight: 1100 },
        { jpegBytes: fakeJpeg2, pixelWidth: 1100, pixelHeight: 800 },
      ],
      { ...DEFAULT_PDF_OPTIONS, pageSize: 'a4', marginPt: 18 },
    );

    const text = new TextDecoder('latin1').decode(pdf);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Count 2');
    expect(text).toContain('/MediaBox [0 0 595 842]');
    expect(text).toContain('/MediaBox [0 0 842 595]');
    expect(text).toContain('xref\n0 9\n');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);

    // Check every listed object offset points to `<id> 0 obj`
    const xrefMatch = text.match(/xref\n0 9\n([\s\S]+?)trailer/);
    expect(xrefMatch).not.toBeNull();
    const lines = xrefMatch![1].trim().split('\n');
    expect(lines.length).toBe(9);
    for (let id = 1; id <= 8; id++) {
      const off = Number(lines[id].slice(0, 10));
      expect(text.slice(off, off + `${id} 0 obj`.length)).toBe(`${id} 0 obj`);
    }
  });

  it('rejects empty page lists and decodes base64 data URLs', () => {
    expect(() => exportPagesToPdf([], DEFAULT_PDF_OPTIONS)).toThrow();
    const bytes = dataUrlToUint8Array('data:image/jpeg;base64,/9j/2Q==');
    expect(Array.from(bytes)).toEqual([0xff, 0xd8, 0xff, 0xd9]);
  });
});
