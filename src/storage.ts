import { recommendFilterPreset } from './filters';
import { DETECTION_MAX_DIM } from './geometry';
import { dataUrlToUint8Array } from './pdfExporter';
import { detectDocumentCornersAccelerated } from './rustEngine';
import type { AppTheme, FilterPreset, Quad, ScanPage } from './types';
import { DEFAULT_ADJUSTMENTS } from './types';

const DB_NAME = 'scammer-local-db';
const DB_VERSION = 4;
const SOURCES_STORE_NAME = 'sources';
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
  source: Blob;
  thumbnailDataUrl?: string;
  sourceWidth: number;
  sourceHeight: number;
  corners: Quad;
  detectionConfidence: 'detected' | 'fallback';
  cropSource?: 'auto' | 'manual' | 'full';
  recommendedPreset?: FilterPreset;
}

export interface SavedDocumentRecord {
  id: string;
  title: string;
  pages: ScanPage[];
  activePageId: string | null;
  updatedAt: number;
}

type LegacyPage = Omit<ScanPage, 'sourceId' | 'source'> & { sourceDataUrl: string };
type StoredPage = Omit<ScanPage, 'source'> | LegacyPage;
type StoredDocument = Omit<SavedDocumentRecord, 'pages'> & { pages: StoredPage[] };

interface StoredSource {
  documentId: string;
  id: string;
  blob: Blob;
}

export interface SavedDocumentSummary {
  id: string;
  title: string;
  pageCount: number;
  coverThumbnailDataUrl: string;
  updatedAt: number;
}

export function toDocumentSummary(record: StoredDocument): SavedDocumentSummary {
  const firstPage = record.pages[0];
  return {
    id: record.id,
    title: record.title,
    pageCount: record.pages.length,
    coverThumbnailDataUrl: firstPage?.thumbnailDataUrl || './logo.png',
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

function decodeLegacySource(url: string): Blob {
  const type = /^data:(image\/[\w.+-]+);base64,/i.exec(url)?.[1];
  if (!type) throw new Error('Invalid saved image');
  return new Blob([dataUrlToUint8Array(url)], { type });
}

export async function encodeSourceJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  const quality = 0.84;
  try {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (blob?.size && blob.type === 'image/jpeg') return blob;
  } catch {
    // Older WebViews may lack toBlob.
  }
  return decodeLegacySource(canvas.toDataURL('image/jpeg', quality));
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
    // Downsample to DETECTION_MAX_DIM before corner detection so full-resolution RGBA buffers stay untouched on import.
    const detScale = Math.min(1, DETECTION_MAX_DIM / Math.max(loaded.width, loaded.height));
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
    const [source, detection] = await Promise.all([encodeSourceJpeg(canvas), detectionPromise]);
    const recommendedPreset = recommendFilterPreset(detImageData.data, detW, detH, detection.corners);

    return {
      name: file.name.replace(/\.[^.]+$/, '') || 'Page',
      source,
      sourceWidth: targetW,
      sourceHeight: targetH,
      corners: detection.corners,
      detectionConfidence: detection.confidence,
      cropSource: 'auto',
      recommendedPreset,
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
    sourceId: id,
    source: input.source,
    thumbnailDataUrl: input.thumbnailDataUrl,
    sourceWidth: input.sourceWidth,
    sourceHeight: input.sourceHeight,
    corners: input.corners,
    detectionConfidence: input.detectionConfidence,
    cropSource: input.cropSource ?? 'auto',
    preset: input.recommendedPreset ?? 'smart_hd',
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
      if (!db.objectStoreNames.contains(SOURCES_STORE_NAME)) {
        db.createObjectStore(SOURCES_STORE_NAME, { keyPath: ['documentId', 'id'] });
      }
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

// Source IDs are strings. An array sorts after all strings in IndexedDB.
function documentSources(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id], [id, []]);
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const documentStores = [DOCS_STORE_NAME, DOCS_META_STORE_NAME, SOURCES_STORE_NAME];

export async function saveDocumentRecord(record: SavedDocumentRecord): Promise<void> {
  const db = await openWorkspaceDb();
  const pending = new Map<string, Blob>();
  const pages = record.pages.map(({ source, ...page }) => {
    pending.set(page.sourceId, source);
    return page;
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(documentStores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const sources = tx.objectStore(SOURCES_STORE_NAME);
    const keys = sources.getAllKeys(documentSources(record.id));
    keys.onsuccess = () => {
      // Each image is immutable. Copies and book halves share the same source ID.
      for (const key of keys.result) {
        if (!pending.delete((key as string[])[1])) sources.delete(key);
      }
      for (const [id, blob] of pending) {
        sources.put({ documentId: record.id, id, blob });
      }
      tx.objectStore(DOCS_STORE_NAME).put({ ...record, pages });
      tx.objectStore(DOCS_META_STORE_NAME).put(toDocumentSummary(record));
    };
  });
}

export async function deleteDocumentRecord(id: string): Promise<void> {
  const db = await openWorkspaceDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(documentStores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore(SOURCES_STORE_NAME).delete(documentSources(id));
    tx.objectStore(DOCS_STORE_NAME).delete(id);
    tx.objectStore(DOCS_META_STORE_NAME).delete(id);
  });
}

async function migrateLegacyDocumentsIfNeeded(db: IDBDatabase): Promise<StoredDocument[]> {
  const tx = db.transaction(DOCS_STORE_NAME);
  const records: StoredDocument[] = await requestResult(tx.objectStore(DOCS_STORE_NAME).getAll());
  const docs = records.filter(d => d && Array.isArray(d.pages) && d.pages.length > 0);

  if (docs.length === 0 && db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
    const legacy: {
      documentTitle?: string;
      pages?: LegacyPage[];
      activePageId?: string | null;
    } | undefined = await requestResult(
      db.transaction(LEGACY_STORE_NAME).objectStore(LEGACY_STORE_NAME).get(LEGACY_WORKSPACE_KEY),
    );
    if (legacy?.pages && legacy.pages.length > 0) {
      const migrated: StoredDocument = {
        id: 'migrated-v1',
        title: legacy.documentTitle || 'Scanned Document',
        pages: legacy.pages,
        activePageId: legacy.activePageId ?? legacy.pages[0]?.id ?? null,
        updatedAt: Date.now(),
      };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(
          [DOCS_STORE_NAME, DOCS_META_STORE_NAME, LEGACY_STORE_NAME],
          'readwrite',
        );
        tx.objectStore(DOCS_STORE_NAME).put(migrated);
        tx.objectStore(DOCS_META_STORE_NAME).put(toDocumentSummary(migrated));
        tx.objectStore(LEGACY_STORE_NAME).delete(LEGACY_WORKSPACE_KEY);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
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
      tx.onabort = () => resolve();
    });
  }

  return docs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function listSavedDocumentSummaries(): Promise<SavedDocumentSummary[]> {
  try {
    const db = await openWorkspaceDb();
    const summaries: SavedDocumentSummary[] = await requestResult(
      db.transaction(DOCS_META_STORE_NAME).objectStore(DOCS_META_STORE_NAME).getAll(),
    );
    const valid = summaries.filter(m => m && typeof m.id === 'string' && m.pageCount > 0);
    if (valid.length) return valid.sort((a, b) => b.updatedAt - a.updatedAt);
    const migrated = await migrateLegacyDocumentsIfNeeded(db);
    return migrated.map(toDocumentSummary);
  } catch {
    return [];
  }
}

export async function loadDocumentRecord(id: string): Promise<SavedDocumentRecord | null> {
  const db = await openWorkspaceDb();
  const tx = db.transaction([DOCS_STORE_NAME, SOURCES_STORE_NAME]);
  const [record, sources]: [StoredDocument | undefined, StoredSource[]] = await Promise.all([
    requestResult(tx.objectStore(DOCS_STORE_NAME).get(id)),
    requestResult(tx.objectStore(SOURCES_STORE_NAME).getAll(documentSources(id))),
  ]);
  if (!record?.pages?.length) return null;
  const byId = new Map(sources.map(item => [item.id, item.blob]));
  const legacy = new Map<string, Pick<ScanPage, 'sourceId' | 'source'>>();
  const pages = record.pages.map(page => {
    if ('sourceDataUrl' in page) {
      const { sourceDataUrl, ...rest } = page;
      let saved = legacy.get(sourceDataUrl);
      if (!saved) {
        saved = { sourceId: page.id, source: decodeLegacySource(sourceDataUrl) };
        legacy.set(sourceDataUrl, saved);
      }
      return { ...rest, ...saved };
    }
    const source = byId.get(page.sourceId);
    if (!source) throw new Error('Missing saved image');
    return { ...page, source };
  });
  return { ...record, pages };
}
