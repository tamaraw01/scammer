import { detectDocumentCornersAccelerated } from './rustEngine';
import type { AppTheme, Quad, ScanPage } from './types';
import { DEFAULT_ADJUSTMENTS } from './types';

const DB_NAME = 'scammer-local-db';
const STORE_NAME = 'workspace';
const WORKSPACE_KEY = 'active-v1';
const THEME_KEY = 'scammer-theme-v1';

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXT = /\.(jpe?g|png|webp)$/i;

export interface DecodedPageInput {
  name: string;
  sourceDataUrl: string;
  sourceWidth: number;
  sourceHeight: number;
  corners: Quad;
  detectionConfidence: 'detected' | 'fallback';
}

export interface PersistedWorkspace {
  documentTitle: string;
  pages: ScanPage[];
  activePageId: string | null;
}

export function loadThemePreference(): AppTheme {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    return saved === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function saveThemePreference(theme: AppTheme): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage unavailable in restricted browser contexts.
  }
}

async function loadImageElement(file: Blob): Promise<{ img: CanvasImageSource; width: number; height: number; cleanup?: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        img: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fall back to HTMLImageElement if createImageBitmap fails on options.
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Gagal membaca data gambar'));
      el.src = url;
    });
    return {
      img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      cleanup: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export async function decodeImageFile(file: File, maxDim = 2000): Promise<DecodedPageInput> {
  const hasValidMime = file.type ? ALLOWED_MIME.has(file.type.toLowerCase()) : false;
  const hasValidExt = ALLOWED_EXT.test(file.name);
  if ((!hasValidMime && !hasValidExt) || file.size === 0) {
    throw new Error(`Format file "${file.name}" tidak didukung. Gunakan foto JPG, PNG, atau WebP.`);
  }

  let loaded: Awaited<ReturnType<typeof loadImageElement>>;
  try {
    loaded = await loadImageElement(file);
  } catch {
    throw new Error(`Gambar "${file.name}" rusak atau tidak dapat didekode oleh browser.`);
  }

  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, maxDim / Math.max(loaded.width, loaded.height));
    const targetW = Math.max(16, Math.round(loaded.width * scale));
    const targetH = Math.max(16, Math.round(loaded.height * scale));

    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Kanvas 2D browser tidak tersedia.');
    }
    ctx.drawImage(loaded.img, 0, 0, targetW, targetH);
    const imageData = ctx.getImageData(0, 0, targetW, targetH);
    const detection = await detectDocumentCornersAccelerated(imageData.data, targetW, targetH);
    const sourceDataUrl = canvas.toDataURL('image/jpeg', 0.92);

    return {
      name: file.name.replace(/\.[^.]+$/, '') || 'Halaman',
      sourceDataUrl,
      sourceWidth: targetW,
      sourceHeight: targetH,
      corners: detection.corners,
      detectionConfidence: detection.confidence,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    loaded.cleanup?.();
  }
}

export function buildScanPage(id: string, input: DecodedPageInput): ScanPage {
  return {
    id,
    name: input.name,
    sourceDataUrl: input.sourceDataUrl,
    sourceWidth: input.sourceWidth,
    sourceHeight: input.sourceHeight,
    corners: input.corners,
    detectionConfidence: input.detectionConfidence,
    preset: 'smart_hd',
    adjustments: { ...DEFAULT_ADJUSTMENTS },
    rotation: 0,
    annotations: [],
  };
}

export async function createSampleDocumentFile(): Promise<File> {
  const width = 900;
  const height = 1160;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Tidak dapat membuat dokumen contoh.');
  }

  // Dark matte desk background so edge detection finds the tilted paper reliably.
  ctx.fillStyle = '#332C26';
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.translate(width * 0.5, height * 0.5);
  ctx.rotate(-0.075);

  const pw = 620;
  const ph = 860;
  const px = -pw / 2;
  const py = -ph / 2;

  ctx.fillStyle = '#FAF8F2';
  ctx.fillRect(px, py, pw, ph);

  // Diagonal lighting shadow across the lower-right half to test Deshadow & Smart HD.
  const grad = ctx.createLinearGradient(px, py, px + pw, py + ph);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
  grad.addColorStop(0.45, 'rgba(0, 0, 0, 0.04)');
  grad.addColorStop(1, 'rgba(20, 18, 16, 0.34)');
  ctx.fillStyle = grad;
  ctx.fillRect(px, py, pw, ph);

  ctx.fillStyle = '#181A1B';
  ctx.font = 'bold 28px sans-serif';
  ctx.fillText('NOTA PENGIRIMAN DOKUMEN', px + 48, py + 76);

  ctx.font = '16px sans-serif';
  ctx.fillStyle = '#3C4246';
  ctx.fillText('Nomor Arsip: DOC-2026-104', px + 48, py + 114);
  ctx.fillText('Tanggal    : 05 Desember 2026', px + 48, py + 140);

  ctx.strokeStyle = '#181A1B';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px + 48, py + 168);
  ctx.lineTo(px + pw - 48, py + 168);
  ctx.stroke();

  const rows = [
    ['Kode', 'Uraian Berkas', 'Jumlah'],
    ['A-01', 'Kontrak Kerja Sama Mitra', '4 lbr'],
    ['A-02', 'Lampiran Spesifikasi Teknis', '8 lbr'],
    ['A-03', 'Berita Acara Serah Terima', '2 lbr'],
    ['A-04', 'Rekapitulasi Pembayaran', '3 lbr'],
  ];

  rows.forEach((row, idx) => {
    const ry = py + 216 + idx * 54;
    ctx.fillStyle = idx === 0 ? '#0D6A62' : '#181A1B';
    ctx.font = idx === 0 ? 'bold 17px sans-serif' : '16px sans-serif';
    ctx.fillText(row[0], px + 48, ry);
    ctx.fillText(row[1], px + 140, ry);
    ctx.fillText(row[2], px + 470, ry);

    ctx.strokeStyle = '#B8B2A6';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px + 48, ry + 18);
    ctx.lineTo(px + pw - 48, ry + 18);
    ctx.stroke();
  });

  ctx.fillStyle = '#2B3034';
  ctx.font = '15px sans-serif';
  ctx.fillText('Catatan: Gunakan mode Potong untuk koreksi kemiringan,', px + 48, py + 560);
  ctx.fillText('lalu coba filter Hapus Bayangan atau Smart HD.', px + 48, py + 586);

  ctx.strokeStyle = '#181A1B';
  ctx.lineWidth = 2;
  ctx.strokeRect(px + 48, py + 650, 200, 90);
  ctx.font = '14px sans-serif';
  ctx.fillText('Tanda Tangan Penerima', px + 62, py + 762);

  ctx.restore();

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Gagal membuat PNG contoh'))), 'image/png');
  });
  return new File([blob], 'contoh-nota-meja.png', { type: 'image/png' });
}

function openWorkspaceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open error'));
  });
}

export async function saveWorkspace(data: PersistedWorkspace): Promise<void> {
  try {
    const db = await openWorkspaceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(data, WORKSPACE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Persistence is best-effort so restricted storage never breaks scanning.
  }
}

export async function loadSavedWorkspace(): Promise<PersistedWorkspace | null> {
  try {
    const db = await openWorkspaceDb();
    const result = await new Promise<PersistedWorkspace | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(WORKSPACE_KEY);
      req.onsuccess = () => resolve((req.result as PersistedWorkspace | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}
