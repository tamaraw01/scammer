import { detectDocumentCornersAccelerated } from './rustEngine';
import type { AppTheme, Quad, ScanPage } from './types';
import { DEFAULT_ADJUSTMENTS } from './types';

const DB_NAME = 'scammer-local-db';
const DB_VERSION = 2;
const LEGACY_STORE_NAME = 'workspace';
const DOCS_STORE_NAME = 'documents';
const LEGACY_WORKSPACE_KEY = 'active-v1';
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

export interface SavedDocumentRecord {
  id: string;
  title: string;
  pages: ScanPage[];
  activePageId: string | null;
  updatedAt: number;
}

export interface SavedDocumentSummary {
  id: string;
  title: string;
  pageCount: number;
  coverThumbnailDataUrl: string;
  updatedAt: number;
}

export function toDocumentSummary(record: SavedDocumentRecord): SavedDocumentSummary {
  const firstPage = record.pages[0];
  return {
    id: record.id,
    title: record.title,
    pageCount: record.pages.length,
    coverThumbnailDataUrl: firstPage?.thumbnailDataUrl || firstPage?.sourceDataUrl || './logo.png',
    updatedAt: record.updatedAt,
  };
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
      el.onerror = () => reject(new Error('Could not decode image data.'));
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
    throw new Error(`Unsupported file format "${file.name}". Use JPG, PNG, or WebP photos.`);
  }

  let loaded: Awaited<ReturnType<typeof loadImageElement>>;
  try {
    loaded = await loadImageElement(file);
  } catch {
    throw new Error(`Image "${file.name}" is damaged or unreadable by this browser.`);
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
      throw new Error('Browser 2D canvas is unavailable.');
    }
    ctx.drawImage(loaded.img, 0, 0, targetW, targetH);
    const imageData = ctx.getImageData(0, 0, targetW, targetH);
    const detection = await detectDocumentCornersAccelerated(imageData.data, targetW, targetH);
    const sourceDataUrl = canvas.toDataURL('image/jpeg', 0.88);

    return {
      name: file.name.replace(/\.[^.]+$/, '') || 'Page',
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

function openWorkspaceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
        db.createObjectStore(LEGACY_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(DOCS_STORE_NAME)) {
        db.createObjectStore(DOCS_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open error'));
  });
}

export async function saveDocumentRecord(record: SavedDocumentRecord): Promise<void> {
  try {
    const db = await openWorkspaceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(DOCS_STORE_NAME, 'readwrite');
      tx.objectStore(DOCS_STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Persistence is best-effort so restricted storage never breaks scanning.
  }
}

export async function deleteDocumentRecord(id: string): Promise<void> {
  try {
    const db = await openWorkspaceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(DOCS_STORE_NAME, 'readwrite');
      tx.objectStore(DOCS_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Persistence is best-effort.
  }
}

async function readAllDocumentsFromDb(): Promise<SavedDocumentRecord[]> {
  try {
    const db = await openWorkspaceDb();
    const docs = await new Promise<SavedDocumentRecord[]>((resolve, reject) => {
      const tx = db.transaction(DOCS_STORE_NAME, 'readonly');
      const req = tx.objectStore(DOCS_STORE_NAME).getAll();
      req.onsuccess = () => resolve(((req.result as SavedDocumentRecord[] | undefined) ?? []).filter((d) => d && Array.isArray(d.pages) && d.pages.length > 0));
      req.onerror = () => reject(req.error);
    });

    // Migrate a single pre-v1.3.0 active workspace if the history store is still empty.
    if (docs.length === 0 && db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
      const legacy = await new Promise<{ documentTitle?: string; pages?: ScanPage[]; activePageId?: string | null } | null>((resolve) => {
        const tx = db.transaction(LEGACY_STORE_NAME, 'readonly');
        const req = tx.objectStore(LEGACY_STORE_NAME).get(LEGACY_WORKSPACE_KEY);
        req.onsuccess = () => resolve((req.result as { documentTitle?: string; pages?: ScanPage[]; activePageId?: string | null } | undefined) ?? null);
        req.onerror = () => resolve(null);
      });
      if (legacy?.pages && legacy.pages.length > 0) {
        const migrated: SavedDocumentRecord = {
          id: 'migrated-v1',
          title: legacy.documentTitle || 'Scanned Document',
          pages: legacy.pages,
          activePageId: legacy.activePageId ?? legacy.pages[0]?.id ?? null,
          updatedAt: Date.now(),
        };
        await new Promise<void>((resolve) => {
          const tx = db.transaction([DOCS_STORE_NAME, LEGACY_STORE_NAME], 'readwrite');
          tx.objectStore(DOCS_STORE_NAME).put(migrated);
          tx.objectStore(LEGACY_STORE_NAME).delete(LEGACY_WORKSPACE_KEY);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
        docs.push(migrated);
      }
    }

    db.close();
    return docs.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function listSavedDocuments(): Promise<SavedDocumentRecord[]> {
  return readAllDocumentsFromDb();
}

export async function listSavedDocumentSummaries(): Promise<SavedDocumentSummary[]> {
  const docs = await readAllDocumentsFromDb();
  return docs.map(toDocumentSummary);
}

export async function loadDocumentRecord(id: string): Promise<SavedDocumentRecord | null> {
  try {
    const db = await openWorkspaceDb();
    const record = await new Promise<SavedDocumentRecord | null>((resolve, reject) => {
      const tx = db.transaction(DOCS_STORE_NAME, 'readonly');
      const req = tx.objectStore(DOCS_STORE_NAME).get(id);
      req.onsuccess = () => {
        const val = req.result as SavedDocumentRecord | undefined;
        resolve(val && Array.isArray(val.pages) && val.pages.length > 0 ? val : null);
      };
      req.onerror = () => reject(req.error);
    });
    db.close();
    return record;
  } catch {
    return null;
  }
}
