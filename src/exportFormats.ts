import type { ExportFormat, ExportScope, ImageExportFormat } from './types';

export interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

const FORMAT_MIME: Record<ImageExportFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

const FORMAT_EXTENSION: Record<ExportFormat, string> = {
  pdf: 'pdf',
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
};

const FORMAT_LABEL: Record<ExportFormat, string> = {
  pdf: 'PDF',
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WebP',
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes standard reflected IEEE 802.3 CRC-32 for PKZIP STORE entries.
 */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a PKZIP 2.0 archive using STORE (method 0) with UTF-8 filenames and CRC-32.
 */
export function buildStoreZip(entries: ReadonlyArray<ZipEntryInput>, now = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = toDosDateTime(now);

  interface PreparedEntry {
    nameBytes: Uint8Array;
    data: Uint8Array;
    crc: number;
    localOffset: number;
  }

  let localSectionBytes = 0;
  let centralDirBytes = 0;
  const prepared: PreparedEntry[] = [];

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '') || 'page';
    const nameBytes = encoder.encode(cleanName);
    const localOffset = localSectionBytes;
    localSectionBytes += 30 + nameBytes.length + entry.data.length;
    centralDirBytes += 46 + nameBytes.length;
    prepared.push({
      nameBytes,
      data: entry.data,
      crc: crc32(entry.data),
      localOffset,
    });
  }

  const totalBytes = localSectionBytes + centralDirBytes + 22;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let cursor = 0;

  for (const item of prepared) {
    view.setUint32(cursor, 0x04034b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 0x0800, true);
    view.setUint16(cursor + 8, 0, true);
    view.setUint16(cursor + 10, dosTime, true);
    view.setUint16(cursor + 12, dosDate, true);
    view.setUint32(cursor + 14, item.crc, true);
    view.setUint32(cursor + 18, item.data.length, true);
    view.setUint32(cursor + 22, item.data.length, true);
    view.setUint16(cursor + 26, item.nameBytes.length, true);
    view.setUint16(cursor + 28, 0, true);
    cursor += 30;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
    out.set(item.data, cursor);
    cursor += item.data.length;
  }

  const centralOffset = cursor;
  for (const item of prepared) {
    view.setUint32(cursor, 0x02014b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 20, true);
    view.setUint16(cursor + 8, 0x0800, true);
    view.setUint16(cursor + 10, 0, true);
    view.setUint16(cursor + 12, dosTime, true);
    view.setUint16(cursor + 14, dosDate, true);
    view.setUint32(cursor + 16, item.crc, true);
    view.setUint32(cursor + 20, item.data.length, true);
    view.setUint32(cursor + 24, item.data.length, true);
    view.setUint16(cursor + 28, item.nameBytes.length, true);
    view.setUint16(cursor + 30, 0, true);
    view.setUint16(cursor + 32, 0, true);
    view.setUint16(cursor + 34, 0, true);
    view.setUint16(cursor + 36, 0, true);
    view.setUint32(cursor + 38, 0, true);
    view.setUint32(cursor + 42, item.localOffset, true);
    cursor += 46;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
  }

  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 4, 0, true);
  view.setUint16(cursor + 6, 0, true);
  view.setUint16(cursor + 8, prepared.length, true);
  view.setUint16(cursor + 10, prepared.length, true);
  view.setUint32(cursor + 12, centralDirBytes, true);
  view.setUint32(cursor + 16, centralOffset, true);
  view.setUint16(cursor + 20, 0, true);

  return out;
}

export interface ParsedPageRange {
  pages: number[];
  error: string | null;
}

/**
 * Parses a 1-based page selection string like "1,3,5-8" into a sorted, de-duplicated,
 * clamped list of 0-based indices. Empty input means "all pages".
 */
export function parsePageRange(raw: string, pageCount: number): ParsedPageRange {
  const text = raw.trim();
  if (!text) {
    return { pages: Array.from({ length: pageCount }, (_, i) => i), error: null };
  }
  if (pageCount < 1) return { pages: [], error: 'No pages to export.' };

  const seen = new Set<number>();
  for (const part of text.split(',')) {
    const chunk = part.trim();
    if (!chunk) continue;
    const range = chunk.match(/^(\d+)\s*(?:-|–|—|\bto\b)\s*(\d+)$/i);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a < 1 || b < 1) return { pages: [], error: `Page numbers start at 1: "${chunk}".` };
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let n = lo; n <= hi && n <= pageCount; n++) seen.add(n);
      continue;
    }
    if (/^\d+$/.test(chunk)) {
      const n = Number(chunk);
      if (n < 1) return { pages: [], error: `Page numbers start at 1: "${chunk}".` };
      if (n <= pageCount) seen.add(n);
      continue;
    }
    return { pages: [], error: `Could not read "${chunk}". Use numbers like 1,3,5-8.` };
  }

  if (seen.size === 0) return { pages: [], error: 'No pages in that range.' };
  return { pages: [...seen].sort((x, y) => x - y).map((n) => n - 1), error: null };
}

export function getFormatMime(format: ImageExportFormat): string {
  return FORMAT_MIME[format];
}

export function getFormatExtension(format: ExportFormat): string {
  return FORMAT_EXTENSION[format];
}

export function getFormatLabel(format: ExportFormat): string {
  return FORMAT_LABEL[format];
}

export function stripExportExtension(rawName: string): string {
  const stem = rawName.trim().replace(/\.(pdf|jpe?g|png|webp|zip)$/i, '').replace(/\.+$/, '');
  return stem || 'scanned-document';
}

export function swapExportExtension(
  rawName: string,
  format: ExportFormat,
  scope: ExportScope,
  pageCount: number,
): string {
  const stem = stripExportExtension(rawName);
  const ext =
    format !== 'pdf' && scope === 'zip' && pageCount > 1 ? 'zip' : getFormatExtension(format);
  return `${stem}.${ext}`;
}

export function buildZipPageFilename(
  rawStem: string,
  pageNumber: number,
  totalPages: number,
  format: ImageExportFormat,
): string {
  const stem = stripExportExtension(rawStem);
  const width = totalPages >= 100 ? 3 : 2;
  const padded = String(Math.max(1, pageNumber)).padStart(width, '0');
  return `${stem}-${padded}.${getFormatExtension(format)}`;
}
