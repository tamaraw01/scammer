import { describe, expect, it } from 'vitest';
import { dataUrlToUint8Array, exportPagesToPdf, resolvePdfPageDimensions } from '../src/pdfExporter';
import { DEFAULT_PDF_OPTIONS } from '../src/types';

describe('pdfExporter', () => {
  it('resolves A4 and Letter orientations accurately', () => {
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
  });

  it('builds a valid multi-page PDF 1.4 byte stream with accurate xref offsets', () => {
    const fakeJpeg1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    const fakeJpeg2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x12, 0xff, 0xd9]);

    const pdf = exportPagesToPdf(
      [
        { jpegBytes: fakeJpeg1, pixelWidth: 800, pixelHeight: 1100 },
        { jpegBytes: fakeJpeg2, pixelWidth: 1100, pixelHeight: 800 },
      ],
      DEFAULT_PDF_OPTIONS,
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
