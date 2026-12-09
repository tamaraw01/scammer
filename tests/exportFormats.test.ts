import { describe, expect, it } from 'vitest';
import {
  buildStoreZip,
  buildZipPageFilename,
  crc32,
  getFormatExtension,
  getFormatMime,
  parsePageRange,
  stripExportExtension,
  swapExportExtension,
} from '../src/exportFormats';

describe('exportFormats', () => {
  it('computes canonical IEEE 802.3 CRC-32 checksum', () => {
    const sample = new TextEncoder().encode('123456789');
    expect(crc32(sample)).toBe(0xcbf43926);
  });

  it('builds valid PKZIP 2.0 STORE archive with multiple entries and exact offsets', () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const fileA = enc.encode('First page');
    const fileB = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    const zip = buildStoreZip(
      [
        { name: 'document-01.txt', data: fileA },
        { name: 'document-02.jpg', data: fileB },
      ],
      new Date(2026, 5, 1, 10, 30, 0),
    );

    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);

    const eocdOffset = zip.length - 22;
    expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
    expect(view.getUint16(eocdOffset + 8, true)).toBe(2);
    expect(view.getUint16(eocdOffset + 10, true)).toBe(2);

    const cdOffset = view.getUint32(eocdOffset + 16, true);
    expect(view.getUint32(cdOffset, true)).toBe(0x02014b50);
    expect(view.getUint16(cdOffset + 8, true)).toBe(0x0800);
    expect(view.getUint16(cdOffset + 10, true)).toBe(0);

    const firstLocalOffset = view.getUint32(cdOffset + 42, true);
    expect(firstLocalOffset).toBe(0);
    const firstNameLen = view.getUint16(0 + 26, true);
    expect(dec.decode(zip.slice(30, 30 + firstNameLen))).toBe('document-01.txt');
    const firstDataStart = 30 + firstNameLen;
    expect(zip.slice(firstDataStart, firstDataStart + fileA.length)).toEqual(fileA);

    const cdEntry1Size = 46 + firstNameLen;
    const cd2Offset = cdOffset + cdEntry1Size;
    expect(view.getUint32(cd2Offset, true)).toBe(0x02014b50);
    const secondLocalOffset = view.getUint32(cd2Offset + 42, true);
    expect(view.getUint32(secondLocalOffset, true)).toBe(0x04034b50);
    const secondNameLen = view.getUint16(secondLocalOffset + 26, true);
    expect(dec.decode(zip.slice(secondLocalOffset + 30, secondLocalOffset + 30 + secondNameLen))).toBe(
      'document-02.jpg',
    );
    const secondDataStart = secondLocalOffset + 30 + secondNameLen;
    expect(zip.slice(secondDataStart, secondDataStart + fileB.length)).toEqual(fileB);
  });

  it('swaps filename extensions cleanly across formats, scopes, and page counts', () => {
    expect(stripExportExtension('Catatan-Rapat.PDF')).toBe('Catatan-Rapat');
    expect(stripExportExtension('   ')).toBe('scanned-document');

    expect(swapExportExtension('nota.pdf', 'jpeg', 'active', 2)).toBe('nota.jpg');
    expect(swapExportExtension('nota.jpg', 'png', 'long', 2)).toBe('nota.png');
    expect(swapExportExtension('nota.png', 'webp', 'active', 1)).toBe('nota.webp');
    expect(swapExportExtension('nota.webp', 'jpeg', 'zip', 2)).toBe('nota.zip');
    expect(swapExportExtension('nota.webp', 'jpeg', 'zip', 1)).toBe('nota.jpg');
    expect(swapExportExtension('nota.zip', 'pdf', 'zip', 3)).toBe('nota.pdf');
    expect(swapExportExtension('nota.jpg', 'pdf', 'all', 3)).toBe('nota.pdf');
    expect(swapExportExtension('nota.pdf', 'png', 'active', 3)).toBe('nota.png');

    expect(getFormatMime('jpeg')).toBe('image/jpeg');
    expect(getFormatMime('png')).toBe('image/png');
    expect(getFormatMime('webp')).toBe('image/webp');
    expect(getFormatExtension('jpeg')).toBe('jpg');
  });

  it('builds padded page filenames for ZIP entries', () => {
    expect(buildZipPageFilename('kontrak.zip', 1, 5, 'jpeg')).toBe('kontrak-01.jpg');
    expect(buildZipPageFilename('kontrak', 12, 120, 'webp')).toBe('kontrak-012.webp');
  });

  it('parses custom page ranges into sorted, de-duplicated 0-based indices', () => {
    expect(parsePageRange('', 4)).toEqual({ pages: [0, 1, 2, 3], error: null });
    expect(parsePageRange('1,3,5-8', 10).pages).toEqual([0, 2, 4, 5, 6, 7]);
    expect(parsePageRange('8-5', 10).pages).toEqual([4, 5, 6, 7]);
    expect(parsePageRange('2,2,1', 3).pages).toEqual([0, 1]);
    expect(parsePageRange('3, 1 , 2', 3).pages).toEqual([0, 1, 2]);
    expect(parsePageRange('1-100', 5).pages).toEqual([0, 1, 2, 3, 4]);
    expect(parsePageRange('9', 3).error).toMatch(/No pages/);
    expect(parsePageRange('abc', 3).error).toMatch(/Could not read/);
    expect(parsePageRange('0', 3).error).toMatch(/start at 1/);
    expect(parsePageRange('1,,2', 3).pages).toEqual([0, 1]);
  });
});
