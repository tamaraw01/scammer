import { detectDocumentCornersAccelerated } from './rustEngine';
import type { AppTheme, Quad, ScanPage } from './types';
import { DEFAULT_ADJUSTMENTS } from './types';

const DB_NAME = 'scammer-local-db';
const DB_VERSION = 3;
const LEGACY_STORE_NAME = 'workspace';
const DOCS_STORE_NAME = 'documents';
const DOCS_META_STORE_NAME = 'doc_summaries';
const LEGACY_WORKSPACE_KEY = 'active-v1';
const THEME_KEY = 'scammer-theme-v1';

let dbPromise: Promise<IDBDatabase> | null = null;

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

export async function encodeSourceJpeg(canvas: HTMLCanvasElement): Promise<string> {
  const quality = 0.84;
  try {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob?.size && blob.type === 'image/jpeg') {
      const reader = new FileReader();
      const url = await new Promise<string | ArrayBuffer | null>(resolve => {
        reader.onloadend = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
      if (typeof url === 'string' && url) return url;
    }
  } catch {
    // Older WebViews may lack toBlob or fail to read the encoded file.
  }
  return canvas.toDataURL('image/jpeg', quality);
}

export async function decodeImageFile(file: File, maxDim = 1800): Promise<DecodedPageInput> {
  const hasValidMime = file.type ? ALLOWED_MIME.has(file.type.toLowerCase()) : false;
  const hasValidExt = ALLOWED_EXT.test(file.name);
  if ((!hasValidMime && !hasValidExt) || file.size === 0) {
    throw new Error(`Unsupported file format "${file.name}". Choose a PDF, JPG, PNG, or WebP file.`);
  }

  let loaded: Awaited<ReturnType<typeof loadImageElement>>;
  try {
    loaded = await loadImageElement(file);
  } catch {
    throw new Error(`Image "${file.name}" is damaged or unreadable by this browser.`);
  }

  const detectCanvas = document.createElement('canvas');
  const canvas = document.createElement('canvas');
  try {
    // Downsample to 240px before corner detection so full-resolution RGBA buffers stay untouched on import.
    const detScale = Math.min(1, 240 / Math.max(loaded.width, loaded.height));
    const detW = Math.max(16, Math.round(loaded.width * detScale));
    const detH = Math.max(16, Math.round(loaded.height * detScale));
    detectCanvas.width = detW;
    detectCanvas.height = detH;
    const detCtx = detectCanvas.getContext('2d');
    if (!detCtx) {
      throw new Error('Browser 2D canvas is unavailable.');
    }
    detCtx.drawImage(loaded.img, 0, 0, detW, detH);
    const detImageData = detCtx.getImageData(0, 0, detW, detH);
    detectCanvas.width = 0;
    detectCanvas.height = 0;

    const detectionPromise = detectDocumentCornersAccelerated(detImageData.data, detW, detH);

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
    const [sourceDataUrl, detection] = await Promise.all([encodeSourceJpeg(canvas), detectionPromise]);

    return {
      name: file.name.replace(/\.[^.]+$/, '') || 'Page',
      sourceDataUrl,
      sourceWidth: targetW,
      sourceHeight: targetH,
      corners: detection.corners,
      detectionConfidence: detection.confidence,
    };
  } finally {
    detectCanvas.width = 0;
    detectCanvas.height = 0;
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
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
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
      if (!db.objectStoreNames.contains(DOCS_META_STORE_NAME)) {
        db.createObjectStore(DOCS_META_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error ?? new Error('IndexedDB open error'));
    };
  });
  return dbPromise;
}

export async function saveDocumentRecord(record: SavedDocumentRecord): Promise<void> {
  try {
    const db = await openWorkspaceDb();
    const summary = toDocumentSummary(record);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([DOCS_STORE_NAME, DOCS_META_STORE_NAME], 'readwrite');
      tx.objectStore(DOCS_STORE_NAME).put(record);
      tx.objectStore(DOCS_META_STORE_NAME).put(summary);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Persistence is best-effort so restricted storage never breaks scanning.
  }
}

export async function deleteDocumentRecord(id: string): Promise<void> {
  try {
    const db = await openWorkspaceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([DOCS_STORE_NAME, DOCS_META_STORE_NAME], 'readwrite');
      tx.objectStore(DOCS_STORE_NAME).delete(id);
      tx.objectStore(DOCS_META_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Persistence is best-effort.
  }
}

async function migrateLegacyDocumentsIfNeeded(db: IDBDatabase): Promise<SavedDocumentRecord[]> {
  const docs = await new Promise<SavedDocumentRecord[]>((resolve, reject) => {
    const tx = db.transaction(DOCS_STORE_NAME, 'readonly');
    const req = tx.objectStore(DOCS_STORE_NAME).getAll();
    req.onsuccess = () =>
      resolve(
        ((req.result as SavedDocumentRecord[] | undefined) ?? []).filter(
          (d) => d && Array.isArray(d.pages) && d.pages.length > 0,
        ),
      );
    req.onerror = () => reject(req.error);
  });

  if (docs.length === 0 && db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
    const legacy = await new Promise<{
      documentTitle?: string;
      pages?: ScanPage[];
      activePageId?: string | null;
    } | null>((resolve) => {
      const tx = db.transaction(LEGACY_STORE_NAME, 'readonly');
      const req = tx.objectStore(LEGACY_STORE_NAME).get(LEGACY_WORKSPACE_KEY);
      req.onsuccess = () =>
        resolve(
          (req.result as {
            documentTitle?: string;
            pages?: ScanPage[];
            activePageId?: string | null;
          } | undefined) ?? null,
        );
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
        const tx = db.transaction(
          [DOCS_STORE_NAME, DOCS_META_STORE_NAME, LEGACY_STORE_NAME],
          'readwrite',
        );
        tx.objectStore(DOCS_STORE_NAME).put(migrated);
        tx.objectStore(DOCS_META_STORE_NAME).put(toDocumentSummary(migrated));
        tx.objectStore(LEGACY_STORE_NAME).delete(LEGACY_WORKSPACE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      docs.push(migrated);
    }
  } else if (docs.length > 0 && db.objectStoreNames.contains(DOCS_META_STORE_NAME)) {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(DOCS_META_STORE_NAME, 'readwrite');
      const store = tx.objectStore(DOCS_META_STORE_NAME);
      for (const doc of docs) {
        store.put(toDocumentSummary(doc));
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  return docs.sort((a, b) => b.updatedAt - a.updatedAt);
}

async function readAllDocumentsFromDb(): Promise<SavedDocumentRecord[]> {
  try {
    const db = await openWorkspaceDb();
    return await migrateLegacyDocumentsIfNeeded(db);
  } catch {
    return [];
  }
}

export async function listSavedDocuments(): Promise<SavedDocumentRecord[]> {
  return readAllDocumentsFromDb();
}

export async function listSavedDocumentSummaries(): Promise<SavedDocumentSummary[]> {
  try {
    const db = await openWorkspaceDb();
    if (db.objectStoreNames.contains(DOCS_META_STORE_NAME)) {
      const metaList = await new Promise<SavedDocumentSummary[]>((resolve, reject) => {
        const tx = db.transaction(DOCS_META_STORE_NAME, 'readonly');
        const req = tx.objectStore(DOCS_META_STORE_NAME).getAll();
        req.onsuccess = () =>
          resolve(
            ((req.result as SavedDocumentSummary[] | undefined) ?? []).filter(
              (m) => m && typeof m.id === 'string' && m.pageCount > 0,
            ),
          );
        req.onerror = () => reject(req.error);
      });
      if (metaList.length > 0) {
        return metaList.sort((a, b) => b.updatedAt - a.updatedAt);
      }
    }
    const migrated = await migrateLegacyDocumentsIfNeeded(db);
    return migrated.map(toDocumentSummary);
  } catch {
    return [];
  }
}

export async function loadDocumentRecord(id: string): Promise<SavedDocumentRecord | null> {
  try {
    const db = await openWorkspaceDb();
    return await new Promise<SavedDocumentRecord | null>((resolve, reject) => {
      const tx = db.transaction(DOCS_STORE_NAME, 'readonly');
      const req = tx.objectStore(DOCS_STORE_NAME).get(id);
      req.onsuccess = () => {
        const val = req.result as SavedDocumentRecord | undefined;
        resolve(val && Array.isArray(val.pages) && val.pages.length > 0 ? val : null);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}
