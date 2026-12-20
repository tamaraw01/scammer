import { createAnnotOverlay } from './annotOverlay';
import {
  clearDecodedSourceCache,
  composePageOnSheetCanvas,
  drawAnnotationsOnContext,
  extractDetectionSample,
  generateFilterPreviews,
  generatePageThumbnail,
  generateThumbnailFromCanvas,
  renderPageForPdfExport,
  renderPagesToLongImageBlob,
  renderPageToImageBlob,
  renderProcessedPage,
  renderSourcePreview,
  renderStitchedPreviewCanvas,
} from './canvasPipeline';
import { createCropOverlay } from './cropOverlay';
import { DocumentManager, type WorkspaceSnapshot } from './documentManager';
import {
  buildStoreZip,
  buildZipPageFilename,
  getFormatLabel,
  getFormatMime,
  parsePageRange,
  stripExportExtension,
  swapExportExtension,
} from './exportFormats';
import { computeOutputDimensions, createInsetQuad } from './geometry';
import { computeExportSheetLayout } from './pdfExporter';
import {
  detectDocumentCornersAccelerated,
  exportPagesToPdfAccelerated,
  initRustEngine,
  isAndroidDevice,
  isInstalledApp,
  isStandalonePwa,
  isTauriRuntime,
  openExternalUrlNative,
  saveExportFileNative,
  type NativeSaveMode,
} from './rustEngine';
import {
  checkForAppUpdate,
  getDismissedUpdateVersion,
  isIosDevice,
  nativeUpdateUrl,
  setDismissedUpdateVersion,
  shouldAutoCheckUpdates,
} from './updateChecker';
import {
  buildScanPage,
  decodeImageFile,
  deleteDocumentRecord,
  listSavedDocumentSummaries,
  loadDocumentRecord,
  loadThemePreference,
  saveDocumentRecord,
  saveThemePreference,
  toDocumentSummary,
  type SavedDocumentRecord,
  type SavedDocumentSummary,
} from './storage';
import {
  DEFAULT_ADJUSTMENTS,
  DEFAULT_PDF_OPTIONS,
  FILTER_META,
  type AnnotationTool,
  type AppTheme,
  type ExportFormat,
  type ExportLayoutOptions,
  type ExportScope,
  type FilterPreset,
  type ImageExportScope,
  type PdfExportOptions,
  type PdfExportScope,
  type Quad,
  type ScanPage,
  type TextAnnotation,
  type WatermarkOptions,
  type WorkspaceMode,
} from './types';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

function makeId(prefix = 'page'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function slugifyFilename(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'scanned-document';
}

type SaveModeChoice = 'quick' | 'pick' | 'share';

interface SaveFileWritableLike {
  write(data: Blob | Uint8Array): Promise<void>;
  close(): Promise<void>;
}

interface SaveFileHandleLike {
  name?: string;
  createWritable(): Promise<SaveFileWritableLike>;
}

interface SavePickerType {
  description: string;
  accept: Record<string, string[]>;
}

interface WindowWithSavePicker extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: SavePickerType[];
  }) => Promise<SaveFileHandleLike>;
}

const SAVE_MODE_STORAGE_KEY = 'scammer-save-mode-v1';
const IOS_PHOTO_MODE_KEY = 'scammer-ios-photo-mode-v1';

function isIosPhotoOutput(format: ExportFormat, scope: ExportScope, pageCount: number): boolean {
  return (format === 'png' || format === 'jpeg') && (pageCount === 1 || scope === 'long') &&
    !isTauriRuntime() && isIosDevice() && supportsFileShare();
}

function supportsSaveFilePicker(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as WindowWithSavePicker).showSaveFilePicker === 'function'
  );
}

function supportsFileShare(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  );
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError')
  );
}

function buildPickerTypes(filename: string, mime: string): SavePickerType[] {
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx >= 0 ? filename.slice(dotIdx).toLowerCase() : '.pdf';
  const cleanMime = mime || 'application/octet-stream';
  return [
    {
      description: `${ext.slice(1).toUpperCase()} file`,
      accept: { [cleanMime]: [ext] },
    },
  ];
}

function loadSavedSaveMode(key: string): SaveModeChoice | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === 'quick' || raw === 'pick' || raw === 'share') return raw;
  } catch {
    // Ignore storage read failures.
  }
  return null;
}

function persistSaveMode(mode: SaveModeChoice, key: string): void {
  try {
    window.localStorage.setItem(key, mode);
  } catch {
    // Ignore storage write failures.
  }
}

function syncRuntimeMode(): void {
  if (isTauriRuntime()) {
    document.documentElement.dataset.runtime = 'tauri';
    return;
  }
  if (isStandalonePwa()) {
    document.documentElement.dataset.runtime = 'standalone';
    return;
  }
  document.documentElement.dataset.runtime = 'web';
}

async function triggerDownload(
  blob: Blob,
  filename: string,
  saveMode: SaveModeChoice = 'quick',
  prePickedHandle: SaveFileHandleLike | null = null,
): Promise<void> {
  if (prePickedHandle) {
    try {
      const writable = await prePickedHandle.createWritable();
      await writable.write(blob);
      await writable.close();
      showExportDone(`Saved: ${prePickedHandle.name || filename}`);
    } catch (err) {
      if (isAbortError(err)) return;
      manager.setError(err instanceof Error ? err.message : 'Could not save file to chosen folder.');
    }
    return;
  }

  if (isTauriRuntime()) {
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const nativeMode: NativeSaveMode = saveMode === 'quick' ? 'quick' : 'pick';
      const result = await saveExportFileNative(bytes, filename, nativeMode);
      if (result) {
        if (result.status === 'cancelled') return;
        showExportDone(`Saved: ${result.location}`);
        return;
      }
    } catch (err) {
      manager.setError(err instanceof Error ? err.message : 'Could not save file to device storage.');
      return;
    }
  }

  if (saveMode === 'share' && supportsFileShare()) {
    try {
      const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        showExportDone(`Saved / Shared: ${filename}`);
        return;
      }
    } catch (err) {
      if (isAbortError(err)) return;
      // Fall through cleanly to direct browser download when share cannot complete.
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showExportDone(`Downloaded: ${filename}`);
}

const initialTheme = loadThemePreference();
document.documentElement.dataset.theme = initialTheme;
syncRuntimeMode();

const manager = new DocumentManager({ theme: initialTheme });

const btnBrandHome = byId<HTMLButtonElement>('btn-brand-home');
const docTitleField = byId<HTMLDivElement>('doc-title-field');
const docTitleInput = byId<HTMLInputElement>('doc-title-input');
const fileInput = byId<HTMLInputElement>('file-input');
const defaultFileTypes = fileInput.accept;
const btnRetake = byId<HTMLButtonElement>('btn-retake');
const cameraTitle = byId<HTMLElement>('camera-dialog-title');
const btnExport = byId<HTMLButtonElement>('btn-export');
const btnTheme = byId<HTMLButtonElement>('btn-theme');
const themeIcon = document.getElementById('theme-icon') as unknown as SVGSVGElement;
const btnPagesDrawer = byId<HTMLButtonElement>('btn-pages-drawer');
const btnCloseDrawer = byId<HTMLButtonElement>('btn-close-drawer');
const drawerBackdrop = byId<HTMLDivElement>('drawer-backdrop');
const pageRail = byId<HTMLElement>('page-rail');
const pageList = byId<HTMLUListElement>('page-list');
const pageCountBadge = byId<HTMLSpanElement>('page-count-badge');
const btnAddCamera = byId<HTMLButtonElement>('btn-add-camera');
const btnAddPage = byId<HTMLButtonElement>('btn-add-page');

const errorBanner = byId<HTMLDivElement>('error-banner');
const errorMessage = byId<HTMLSpanElement>('error-message');
const btnDismissError = byId<HTMLButtonElement>('btn-dismiss-error');
const loadingBanner = byId<HTMLDivElement>('loading-banner');
const loadingMessage = byId<HTMLSpanElement>('loading-message');
const exportDoneDialog = byId<HTMLDialogElement>('export-done-dialog');
const exportDoneMessage = byId<HTMLParagraphElement>('export-done-message');
const exportDoneTitle = byId<HTMLElement>('export-done-title');
const exportDoneBadge = exportDoneDialog.querySelector<HTMLElement>('.done-badge-icon')!;
const btnSharePhoto = byId<HTMLButtonElement>('btn-export-share-again');
const btnDownloadPhoto = byId<HTMLButtonElement>('btn-export-download-fallback');
const btnCloseExportDone = byId<HTMLButtonElement>('btn-close-export-done');
const btnExportGoHome = byId<HTMLButtonElement>('btn-export-go-home');
const btnDismissExportDone = byId<HTMLButtonElement>('btn-dismiss-export-done');
const updateBanner = byId<HTMLDivElement>('update-banner');
const updateMessage = byId<HTMLSpanElement>('update-message');
const btnDownloadUpdate = byId<HTMLAnchorElement>('btn-download-update');
const btnDismissUpdate = byId<HTMLButtonElement>('btn-dismiss-update');

const emptyState = byId<HTMLElement>('empty-state');
const dropzone = byId<HTMLDivElement>('dropzone');
const btnEmptyUpload = byId<HTMLButtonElement>('btn-empty-upload');
const btnEmptyCamera = byId<HTMLButtonElement>('btn-empty-camera');
const historySection = byId<HTMLElement>('history-section');
const historyCountBadge = byId<HTMLSpanElement>('history-count-badge');
const historyList = byId<HTMLUListElement>('history-list');
const aboutSection = byId<HTMLElement>('about-section');
const aboutDisclosure = byId<HTMLDetailsElement>('about-disclosure');
const siteFooter = byId<HTMLElement>('site-footer');
const footerAboutLink = byId<HTMLAnchorElement>('footer-about-link');
const btnAboutStart = byId<HTMLButtonElement>('btn-about-start');

const workspaceShell = byId<HTMLElement>('workspace-shell');
const tabCrop = byId<HTMLButtonElement>('tab-crop');
const tabFilter = byId<HTMLButtonElement>('tab-filter');
const tabAnnotate = byId<HTMLButtonElement>('tab-annotate');
const btnRotateLeft = byId<HTMLButtonElement>('btn-rotate-left');
const btnRotateRight = byId<HTMLButtonElement>('btn-rotate-right');
const btnCompare = byId<HTMLButtonElement>('btn-compare');

const canvasViewport = byId<HTMLDivElement>('canvas-viewport');
const stageCanvas = byId<HTMLCanvasElement>('stage-canvas');
const annotLayer = byId<HTMLDivElement>('annot-layer');

const panelCrop = byId<HTMLDivElement>('panel-crop');
const panelFilter = byId<HTMLDivElement>('panel-filter');
const panelAnnotate = byId<HTMLDivElement>('panel-annotate');

const cropStatus = byId<HTMLDivElement>('crop-status');
const cropStatusText = byId<HTMLSpanElement>('crop-status-text');
const scanStatus = byId<HTMLDivElement>('scan-status');
const scanStatusText = byId<HTMLSpanElement>('scan-status-text');
const btnAutoDetect = byId<HTMLButtonElement>('btn-auto-detect');
const btnFullFrame = byId<HTMLButtonElement>('btn-full-frame');
const btnSplitBook = byId<HTMLButtonElement>('btn-split-book');
const btnApplyCrop = byId<HTMLButtonElement>('btn-apply-crop');

const filterGrid = byId<HTMLDivElement>('filter-grid');
const sliderBrightness = byId<HTMLInputElement>('slider-brightness');
const sliderContrast = byId<HTMLInputElement>('slider-contrast');
const sliderSharpness = byId<HTMLInputElement>('slider-sharpness');
const valBrightness = byId<HTMLSpanElement>('val-brightness');
const valContrast = byId<HTMLSpanElement>('val-contrast');
const valSharpness = byId<HTMLSpanElement>('val-sharpness');
const btnResetFilter = byId<HTMLButtonElement>('btn-reset-filter');
const btnApplyAllFilters = byId<HTMLButtonElement>('btn-apply-all-filters');

const sliderAnnotSize = byId<HTMLInputElement>('slider-annot-size');
const valAnnotSize = byId<HTMLSpanElement>('val-annot-size');
const btnUndoAnnot = byId<HTMLButtonElement>('btn-undo-annot');
const btnClearAnnot = byId<HTMLButtonElement>('btn-clear-annot');
const annotList = byId<HTMLUListElement>('annot-list');

const cameraDialog = byId<HTMLDialogElement>('camera-dialog');
const cameraVideo = byId<HTMLVideoElement>('camera-video');
const cameraError = byId<HTMLParagraphElement>('camera-error');
const btnCloseCamera = byId<HTMLButtonElement>('btn-close-camera');
const btnCameraTorch = byId<HTMLButtonElement>('btn-camera-torch');
const btnCaptureFrame = byId<HTMLButtonElement>('btn-capture-frame');
const btnCameraFallbackFile = byId<HTMLButtonElement>('btn-camera-fallback-file');

const exportDialog = byId<HTMLDialogElement>('export-dialog');
const exportForm = byId<HTMLFormElement>('export-form');
const exportSummary = byId<HTMLParagraphElement>('export-summary');
const exportPreviewMeta = byId<HTMLSpanElement>('export-preview-meta');
const exportPreviewNav = byId<HTMLDivElement>('export-preview-nav');
const btnExportPrev = byId<HTMLButtonElement>('btn-export-prev');
const btnExportNext = byId<HTMLButtonElement>('btn-export-next');
const exportPreviewPageNum = byId<HTMLSpanElement>('export-preview-page-num');
const exportPreviewStage = byId<HTMLDivElement>('export-preview-stage');
const exportPreviewCanvas = byId<HTMLCanvasElement>('export-preview-canvas');
const exportPreviewLoading = byId<HTMLDivElement>('export-preview-loading');
const exportPreviewError = byId<HTMLParagraphElement>('export-preview-error');
const exportFormatButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-export-format]'));
const exportScopeGroup = byId<HTMLDivElement>('export-scope-group');
const exportScopeSelect = byId<HTMLSelectElement>('export-scope');
const exportPageRangeGroup = byId<HTMLDivElement>('export-page-range-group');
const exportPageRangeInput = byId<HTMLInputElement>('export-page-range');
const exportPageRangeError = byId<HTMLParagraphElement>('export-page-range-error');
const exportFilenameInput = byId<HTMLInputElement>('export-filename');
const exportSaveModeGroup = byId<HTMLDivElement>('export-save-mode-group');
const exportSaveModeSelect = byId<HTMLSelectElement>('export-save-mode');
const exportLocationHint = byId<HTMLParagraphElement>('export-location-hint');
const exportPdfOptions = byId<HTMLDivElement>('export-pdf-options');
const exportPageSizeSelect = byId<HTMLSelectElement>('export-page-size');
const exportOrientationSelect = byId<HTMLSelectElement>('export-orientation');
const exportMarginSelect = byId<HTMLSelectElement>('export-margin');
const exportQualityGroup = byId<HTMLDivElement>('export-quality-group');
const exportQualitySlider = byId<HTMLInputElement>('export-quality');
const exportQualityVal = byId<HTMLSpanElement>('export-quality-val');
const exportWatermarkCheck = byId<HTMLInputElement>('export-watermark-enabled');
const exportWatermarkFields = byId<HTMLDivElement>('export-watermark-fields');
const exportWatermarkText = byId<HTMLInputElement>('export-watermark-text');
const exportWatermarkOpacity = byId<HTMLInputElement>('export-watermark-opacity');
const exportWatermarkOpacityVal = byId<HTMLSpanElement>('export-watermark-opacity-val');
const exportWatermarkTiled = byId<HTMLInputElement>('export-watermark-tiled');
const btnCancelExport = byId<HTMLButtonElement>('btn-cancel-export');
const btnExportBack = byId<HTMLButtonElement>('btn-export-back');
const btnConfirmExport = byId<HTMLButtonElement>('btn-confirm-export');
const btnGetApp = byId<HTMLButtonElement>('btn-get-app');
const installDialog = byId<HTMLDialogElement>('install-dialog');
const btnCloseInstall = byId<HTMLButtonElement>('btn-close-install');
const installPwaCard = byId<HTMLDivElement>('install-pwa-card');
const btnInstallPwa = byId<HTMLButtonElement>('btn-install-pwa');
const btnAddPageMobile = byId<HTMLButtonElement>('btn-add-page-mobile');
const addPageDialog = byId<HTMLDialogElement>('add-page-dialog');
const btnCloseAddPage = byId<HTMLButtonElement>('btn-close-add-page');
const btnAddPageCamera = byId<HTMLButtonElement>('btn-add-page-camera');
const btnAddPagePhotos = byId<HTMLButtonElement>('btn-add-page-photos');

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

type HistoryLayer =
  | 'home'
  | 'workspace'
  | 'drawer'
  | 'export'
  | 'export-done'
  | 'camera'
  | 'install'
  | 'add-page';

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let installedInThisTab = false;

let selectedExportFormat: ExportFormat = 'pdf';
let selectedPdfScope: PdfExportScope = 'all';
let selectedExportScope: ImageExportScope = 'zip';
let selectedPageRange = '';
let lastExportPageCount = 0;
let exportScopeKindKey = '';
let exportPreviewPageIdx = 0;
let exportPreviewSeq = 0;
let exportPreviewRaf = 0;
const exportPreviewCache = new Map<string, HTMLCanvasElement>();
let savedDocs: SavedDocumentSummary[] = [];
type IngestMode = 'new' | 'append' | { replacePageId: string };
let ingestMode: IngestMode = 'new';
let cameraSession = 0;
let importGeneration = 0;
let torchEnabled = false;
let suppressPopCount = 0;

let currentAnnotTool: AnnotationTool = 'redact';
let currentAnnotColor = '#181A19';
let cameraStream: MediaStream | null = null;
let lastDialogTrigger: HTMLElement | null = null;
let lastRenderedTheme: AppTheme | null = null;
let renderSeq = 0;
let autoDetectSeq = 0;
let previewSeq = 0;
let lastStageKey = '';
let lastBaseStageKey = '';
let lastCropSourceKey = '';
let lastPreviewKey = '';
let lastPageListKey = '';
let lastPageStructureKey = '';
let lastAnnotListKey = '';
let persistTimer: number | null = null;
let activePersistPromise: Promise<void> = Promise.resolve();
let lastPersistedContentKey = '';
let stageRendering = false;
let pendingStageSnap: WorkspaceSnapshot | null = null;
const baseStageCanvas = document.createElement('canvas');

if (typeof window !== 'undefined' && (!history.state || !('scammerLayer' in history.state))) {
  history.replaceState({ scammerLayer: 'home' satisfies HistoryLayer }, '');
}

function currentHistoryLayer(): HistoryLayer {
  const st = history.state as { scammerLayer?: HistoryLayer } | null;
  return st?.scammerLayer ?? 'home';
}

function pushHistoryLayer(layer: HistoryLayer): void {
  if (currentHistoryLayer() === layer) return;
  history.pushState({ scammerLayer: layer }, '');
}

function popHistoryLayer(expected: HistoryLayer): void {
  if (currentHistoryLayer() === expected) {
    suppressPopCount += 1;
    history.back();
  }
}

let exportInProgress = false;
let pendingPhotoExport: File | null = null;
const photoHint = 'Open the share sheet and choose Save Image to add this image to Photos.';

function showExportDone(message: string, photo: File | null = null): void {
  pendingPhotoExport = photo;
  exportDoneTitle.textContent = photo ? 'Image Ready' : 'File Saved';
  exportDoneBadge.hidden = !!photo;
  btnSharePhoto.hidden = btnDownloadPhoto.hidden = !photo;
  btnSharePhoto.disabled = false;
  btnExportGoHome.classList.toggle('btn-primary', !photo);
  btnExportGoHome.classList.toggle('btn-secondary', !!photo);
  exportDoneMessage.textContent = message;
  lastDialogTrigger = btnExport;
  if (!exportDoneDialog.open) {
    exportDoneDialog.showModal();
  }
  pushHistoryLayer('export-done');
  if (photo) btnSharePhoto.focus();
}

btnSharePhoto.addEventListener('click', async () => {
  const file = pendingPhotoExport;
  if (!file) return;
  const data = { files: [file] };
  try {
    if (!supportsFileShare() || !navigator.canShare(data)) {
      exportDoneMessage.textContent = 'This device can’t share this image. Choose Download Instead to save it to Files.';
      return;
    }
    // Keep share in the tap handler. Rendering first can exhaust iOS user activation.
    btnSharePhoto.disabled = true;
    await navigator.share(data);
    if (pendingPhotoExport === file) {
      exportDoneMessage.textContent = 'Shared. Check the selected app to confirm.';
    }
  } catch (err) {
    if (pendingPhotoExport === file) {
      exportDoneMessage.textContent = isAbortError(err) ? photoHint : 'Sharing failed. Try again or choose Download Instead.';
    }
  } finally {
    if (pendingPhotoExport === file) {
      btnSharePhoto.disabled = false;
      btnSharePhoto.focus();
    }
  }
});

btnDownloadPhoto.addEventListener('click', () => {
  const file = pendingPhotoExport;
  if (file) void triggerDownload(file, file.name);
});

function closeExportDoneUiOnly(): void {
  pendingPhotoExport = null;
  if (exportDoneDialog.open) {
    exportDoneDialog.close();
  }
  if (manager.getSnapshot().view === 'workspace') {
    lastDialogTrigger?.focus();
  }
}

function hideExportDone(): void {
  closeExportDoneUiOnly();
  popHistoryLayer('export-done');
}

function flushPendingPersistence(): void {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistSnapshotNow(manager.getSnapshot());
}

function returnToHomeUiOnly(): void {
  importGeneration++;
  pendingThumbnails.clear();
  flushPendingPersistence();
  clearDecodedSourceCache();
  annotOverlay.clearSelection();
  setDrawerOpenUi(false);
  closeExportDoneUiOnly();
  manager.goHome();
}

function returnToHome(): void {
  const wasWorkspace = manager.getSnapshot().view === 'workspace';
  returnToHomeUiOnly();
  if (wasWorkspace) {
    popHistoryLayer('workspace');
  }
}

const historyTime = new Intl.DateTimeFormat('en-US', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

function formatHistoryTime(ts: number): string {
  try {
    return historyTime.format(ts);
  } catch {
    return '';
  }
}

let renderedHistory: SavedDocumentSummary[] | undefined;
function renderHistoryList(): void {
  if (emptyState.hidden || renderedHistory === savedDocs) return;
  renderedHistory = savedDocs;
  historyList.innerHTML = '';
  historyCountBadge.textContent = String(savedDocs.length);
  historySection.hidden = savedDocs.length === 0;

  savedDocs.forEach((doc) => {
    const displayTitle = doc.title.trim() || 'Scanned Document';
    const li = document.createElement('li');
    li.className = 'history-card';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'history-open-btn';
    openBtn.setAttribute('aria-label', `Open document ${displayTitle}`);

    const thumb = document.createElement('img');
    thumb.className = 'history-thumb';
    thumb.width = 44;
    thumb.height = 56;
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    thumb.src = doc.coverThumbnailDataUrl || './logo.png';

    const info = document.createElement('div');
    info.className = 'history-info';

    const titleEl = document.createElement('span');
    titleEl.className = 'history-title';
    titleEl.textContent = displayTitle;

    const metaEl = document.createElement('span');
    metaEl.className = 'history-meta';
    const when = formatHistoryTime(doc.updatedAt);
    const pageWord = doc.pageCount === 1 ? 'page' : 'pages';
    metaEl.textContent = when ? `${doc.pageCount} ${pageWord} · ${when}` : `${doc.pageCount} ${pageWord}`;

    info.append(titleEl, metaEl);
    openBtn.append(thumb, info);
    openBtn.addEventListener('click', async () => {
      await activePersistPromise;
      const current = manager.getSnapshot();
      if (current.documentId === doc.id && !lastPersistedContentKey) {
        manager.openWorkspace();
        pushHistoryLayer('workspace');
        return;
      }
      const fullDoc = await loadDocumentRecord(doc.id).catch(() => null);
      if (!fullDoc) {
        manager.setError('Could not open this scan. Try reopening the app.');
        return;
      }
      hideExportDone();
      importGeneration++;
      manager.openDocument(fullDoc);
      lastPersistedContentKey = buildPersistContentKey(manager.getSnapshot());
      pushHistoryLayer('workspace');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-small btn-danger-outline history-del-btn';
    delBtn.setAttribute('aria-label', `Delete ${displayTitle} from history`);
    delBtn.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M5.5 5.5 14.5 14.5M14.5 5.5 5.5 14.5"/></svg>';
    delBtn.addEventListener('click', () => {
      savedDocs = savedDocs.filter((d) => d.id !== doc.id);
      renderHistoryList();
      if (manager.getSnapshot().documentId === doc.id) {
        manager.resetWorkspace();
        lastPersistedContentKey = '';
        clearDecodedSourceCache();
      }
      queueDelete(doc.id);
    });

    li.append(openBtn, delBtn);
    historyList.appendChild(li);
  });
}

function queueDelete(id: string): void {
  activePersistPromise = activePersistPromise.then(() => deleteDocumentRecord(id)).catch(async () => {
    savedDocs = await listSavedDocumentSummaries();
    renderHistoryList();
    manager.setError('Could not delete this scan from history.');
  });
}

function buildPersistContentKey(snap: WorkspaceSnapshot): string {
  return snap.documentId ? `${snap.documentId}:${snap.contentVersion}` : '';
}

function persistSnapshotNow(snap: WorkspaceSnapshot): void {
  if (!snap.documentId) return;
  const contentKey = buildPersistContentKey(snap);
  if (contentKey === lastPersistedContentKey) return;
  lastPersistedContentKey = contentKey;

  if (snap.pages.length === 0) {
    savedDocs = savedDocs.filter((d) => d.id !== snap.documentId);
    renderHistoryList();
    queueDelete(snap.documentId);
    return;
  }
  const record: SavedDocumentRecord = {
    id: snap.documentId,
    title: snap.documentTitle.trim() || 'Scanned Document',
    pages: snap.pages,
    activePageId: snap.activePageId,
    updatedAt: Date.now(),
  };
  savedDocs = [toDocumentSummary(record), ...savedDocs.filter((d) => d.id !== record.id)];
  renderHistoryList();
  activePersistPromise = activePersistPromise.then(() => saveDocumentRecord(record)).catch(() => {
    if (lastPersistedContentKey !== contentKey) return;
    manager.setError('Could not save changes to history. Export this scan before closing the app.');
    lastPersistedContentKey = '';
  });
}

const filterButtons = new Map<FilterPreset, HTMLButtonElement>();
const filterThumbs = new Map<FilterPreset, HTMLImageElement>();
for (const meta of FILTER_META) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'filter-btn';
  btn.dataset.filter = meta.id;
  btn.setAttribute('aria-pressed', 'false');
  btn.setAttribute('aria-label', meta.label);
  btn.title = meta.description;

  const box = document.createElement('span');
  box.className = 'filter-thumb-box';
  box.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('img');
  thumb.className = 'filter-thumb';
  thumb.width = 76;
  thumb.height = 58;
  thumb.alt = '';
  thumb.hidden = true;
  box.appendChild(thumb);

  const label = document.createElement('span');
  label.className = 'filter-btn-title';
  label.textContent = meta.label;

  btn.append(box, label);
  btn.addEventListener('click', () => {
    const active = manager.getActivePage();
    if (!active) return;
    manager.updatePage(active.id, () => ({ preset: meta.id }));
  });
  filterButtons.set(meta.id, btn);
  filterThumbs.set(meta.id, thumb);
  filterGrid.appendChild(btn);
}

async function refreshFilterPreviews(page: ScanPage): Promise<void> {
  const key = JSON.stringify({ id: page.id, rot: page.rotation, crn: page.corners });
  if (key === lastPreviewKey) return;
  lastPreviewKey = key;
  const seq = ++previewSeq;
  try {
    const previews = await generateFilterPreviews(page);
    if (seq !== previewSeq) return;
    for (const [presetId, thumb] of filterThumbs.entries()) {
      const url = previews.get(presetId);
      if (url) {
        thumb.src = url;
        thumb.hidden = false;
      }
    }
  } catch {
    // Keep previous preview thumbnails if offscreen generation fails.
  }
}

const cropOverlay = createCropOverlay(canvasViewport, (nextCorners) => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, () => ({
    corners: nextCorners,
    detectionConfidence: 'fallback',
    cropSource: 'manual',
  }));
});

const pendingThumbnails = new Set<string>();
let refreshingThumbnails = false;

async function refreshThumbnail(pageId: string): Promise<void> {
  pendingThumbnails.add(pageId);
  if (refreshingThumbnails) return;
  refreshingThumbnails = true;
  try {
    // Decode one source at a time, even when a filter changes every page.
    for (const id of pendingThumbnails) {
      pendingThumbnails.delete(id);
      const target = manager.getPage(id);
      if (!target) continue;
      try {
        const thumbnailDataUrl = await generatePageThumbnail(target);
        const current = manager.getPage(id);
        if (current && current.thumbnailDataUrl !== thumbnailDataUrl &&
            getExportPageContentKey(current) === getExportPageContentKey(target)) {
          manager.updatePage(id, () => ({ thumbnailDataUrl }));
        }
      } catch {
        // Keep the existing thumbnail if rendering fails.
      }
    }
  } finally {
    refreshingThumbnails = false;
  }
}

async function ingestFiles(files: FileList | File[], mode: IngestMode): Promise<void> {
  const list = Array.from(files);
  if (!list.length || manager.getSnapshot().loadingLabel || exportInProgress) return;
  if (typeof mode === 'object' && (list.length !== 1 || list[0].type === 'application/pdf' || /\.pdf$/i.test(list[0].name))) {
    manager.setError('Choose one photo to replace this page.');
    return;
  }
  const generation = ++importGeneration;

  hideExportDone();
  manager.setError(null);
  manager.setLoading(`Loading ${list.length} ${list.length === 1 ? 'file' : 'files'} locally...`);

  const created: ScanPage[] = [];
  const errors: string[] = [];

  const checkActive = () => {
    if (generation !== importGeneration) throw new DOMException('Import cancelled', 'AbortError');
  };
  for (const file of list) {
    try {
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      const inputs = isPdf
        ? await (await import('./pdfImport')).decodePdf(file, (n, total) => {
            checkActive();
            manager.setLoading(`Reading PDF page ${n} of ${total}...`);
          })
        : [await decodeImageFile(file)];
      const pages = inputs.map(input => buildScanPage(makeId('page'), input));
      for (const page of pages) {
        checkActive();
        if (isPdf) page.preset = 'original';
        if (!page.thumbnailDataUrl) page.thumbnailDataUrl = await generatePageThumbnail(page);
      }
      created.push(...pages);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `Failed to load ${file.name}`);
    }
    if (generation !== importGeneration) break;
  }

  manager.setLoading(null);
  if (generation !== importGeneration) return;
  if (created.length > 0) {
    const snap = manager.getSnapshot();
    if (typeof mode === 'object') {
      if (!manager.replaceActivePage(mode.replacePageId, created[0])) return;
      annotOverlay.clearSelection();
      clearDecodedSourceCache(new Set(manager.getSnapshot().pages.map(page => page.source)));
    } else {
      if (mode === 'new' || !snap.documentId) {
        manager.startNewDocument(makeId('doc'), created);
      } else {
        manager.addPages(created);
      }
      if (currentHistoryLayer() === 'camera') {
        history.replaceState({ scammerLayer: 'workspace' satisfies HistoryLayer }, '');
      } else {
        pushHistoryLayer('workspace');
      }
    }
    persistSnapshotNow(manager.getSnapshot());
  }
  if (errors.length > 0) {
    manager.setError(errors.join(' '));
  }
}

function setDrawerOpenUi(open: boolean): void {
  pageRail.dataset.open = open ? 'true' : 'false';
  drawerBackdrop.hidden = !open;
  btnPagesDrawer.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    btnCloseDrawer.focus();
  } else if (document.activeElement && pageRail.contains(document.activeElement)) {
    btnPagesDrawer.focus();
  }
}

function setDrawerOpen(open: boolean): void {
  setDrawerOpenUi(open);
  if (open) {
    pushHistoryLayer('drawer');
  } else {
    popHistoryLayer('drawer');
  }
}

btnPagesDrawer.addEventListener('click', () => {
  const isOpen = pageRail.dataset.open === 'true';
  setDrawerOpen(!isOpen);
});
btnCloseDrawer.addEventListener('click', () => setDrawerOpen(false));
drawerBackdrop.addEventListener('click', () => setDrawerOpen(false));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && pageRail.dataset.open === 'true') {
    setDrawerOpen(false);
  }
});

function openFilePicker(mode: IngestMode): void {
  ingestMode = mode;
  fileInput.multiple = typeof mode !== 'object';
  fileInput.accept = fileInput.multiple ? defaultFileTypes : 'image/jpeg,image/png,image/webp';
  fileInput.value = '';
  fileInput.click();
}

fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files.length > 0) {
    const picked = Array.from(fileInput.files);
    const mode = manager.getSnapshot().view === 'home' && typeof ingestMode !== 'object' ? 'new' : ingestMode;
    fileInput.value = '';
    void ingestFiles(picked, mode);
  }
});

btnEmptyUpload.addEventListener('click', () => openFilePicker('new'));
btnAddCamera.addEventListener('click', () => {
  setDrawerOpenUi(false);
  void openCameraModal(btnAddCamera, 'append');
});
btnAddPage.addEventListener('click', () => {
  setDrawerOpen(false);
  openFilePicker('append');
});

['dragenter', 'dragover'].forEach((evName) => {
  dropzone.addEventListener(evName, (e) => {
    e.preventDefault();
    dropzone.dataset.dragOver = 'true';
  });
});

['dragleave', 'drop'].forEach((evName) => {
  dropzone.addEventListener(evName, (e) => {
    e.preventDefault();
    dropzone.dataset.dragOver = 'false';
  });
});

dropzone.addEventListener('drop', (e) => {
  const dt = e.dataTransfer;
  if (dt && dt.files.length > 0) {
    void ingestFiles(dt.files, 'new');
  }
});

btnTheme.addEventListener('click', () => {
  const current = manager.getSnapshot().theme;
  const next = current === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  saveThemePreference(next);
  manager.setTheme(next);
});

docTitleInput.addEventListener('input', () => {
  manager.setDocumentTitle(docTitleInput.value);
});

btnDismissError.addEventListener('click', () => manager.setError(null));

function switchMode(mode: WorkspaceMode): void {
  if (mode !== 'annotate') {
    annotOverlay.clearSelection();
  }
  manager.setMode(mode);
}
tabCrop.addEventListener('click', () => switchMode('crop'));
tabFilter.addEventListener('click', () => switchMode('filter'));
tabAnnotate.addEventListener('click', () => switchMode('annotate'));

btnBrandHome.addEventListener('click', returnToHome);
btnExportGoHome.addEventListener('click', () => {
  if (exportDoneDialog.open) {
    exportDoneDialog.close();
  }
  if (currentHistoryLayer() === 'export-done') {
    history.replaceState({ scammerLayer: 'workspace' satisfies HistoryLayer }, '');
  }
  returnToHome();
});
btnDismissExportDone.addEventListener('click', hideExportDone);
btnCloseExportDone.addEventListener('click', hideExportDone);
exportDoneDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  hideExportDone();
});
exportDoneDialog.addEventListener('click', (e) => {
  if (e.target === exportDoneDialog) hideExportDone();
});

btnRotateLeft.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  const inCrop = manager.getSnapshot().mode === 'crop';
  manager.rotatePage(active.id, -90);
  if (inCrop) void refreshThumbnail(active.id);
});

btnRotateRight.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  const inCrop = manager.getSnapshot().mode === 'crop';
  manager.rotatePage(active.id, 90);
  if (inCrop) void refreshThumbnail(active.id);
});

btnCompare.addEventListener('click', () => {
  const snap = manager.getSnapshot();
  manager.setCompareOriginal(!snap.compareOriginal);
});

btnAutoDetect.addEventListener('click', async () => {
  const initialSnap = manager.getSnapshot();
  const active = initialSnap.pages.find((p) => p.id === initialSnap.activePageId);
  if (!active || initialSnap.mode !== 'crop') return;
  const seq = ++autoDetectSeq;
  const pageId = active.id;
  const initialCornersKey = JSON.stringify(active.corners);
  const initialRotation = active.rotation;
  const initialPagesCount = initialSnap.pages.length;
  btnAutoDetect.disabled = true;
  btnAutoDetect.setAttribute('aria-busy', 'true');
  try {
    const sample = await extractDetectionSample(active);
    const res = await detectDocumentCornersAccelerated(sample.data, sample.width, sample.height);
    if (seq !== autoDetectSeq) return;
    const latestSnap = manager.getSnapshot();
    const latest = latestSnap.pages.find((p) => p.id === latestSnap.activePageId);
    if (
      !latest ||
      latest.id !== pageId ||
      latestSnap.view !== 'workspace' ||
      latestSnap.mode !== 'crop' ||
      latestSnap.pages.length !== initialPagesCount ||
      JSON.stringify(latest.corners) !== initialCornersKey ||
      latest.rotation !== initialRotation
    ) {
      return;
    }
    manager.updatePage(pageId, () => ({
      corners: res.corners,
      detectionConfidence: res.confidence,
      cropSource: 'auto',
    }));
    void refreshThumbnail(pageId);
  } finally {
    if (seq === autoDetectSeq) {
      btnAutoDetect.disabled = false;
      btnAutoDetect.removeAttribute('aria-busy');
    }
  }
});

btnFullFrame.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, () => ({
    corners: createInsetQuad(0),
    detectionConfidence: 'fallback',
    cropSource: 'full',
  }));
  void refreshThumbnail(active.id);
});

btnSplitBook.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  const rightId = makeId('page');
  manager.splitPageAsBook(active.id, () => rightId);
  void refreshThumbnail(active.id);
  void refreshThumbnail(rightId);
});

btnApplyCrop.addEventListener('click', () => {
  manager.setMode('filter');
});

function syncAdjustment(patch: Partial<{ brightness: number; contrast: number; sharpness: number }>): void {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, (p) => ({
    adjustments: { ...p.adjustments, ...patch },
  }));
}

sliderBrightness.addEventListener('input', () => {
  valBrightness.textContent = sliderBrightness.value;
  syncAdjustment({ brightness: Number(sliderBrightness.value) });
});

sliderContrast.addEventListener('input', () => {
  valContrast.textContent = sliderContrast.value;
  syncAdjustment({ contrast: Number(sliderContrast.value) });
});

sliderSharpness.addEventListener('input', () => {
  valSharpness.textContent = sliderSharpness.value;
  syncAdjustment({ sharpness: Number(sliderSharpness.value) });
});

btnResetFilter.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, () => ({
    preset: 'original',
    adjustments: { ...DEFAULT_ADJUSTMENTS },
  }));
});

btnApplyAllFilters.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.applyFilterToAll(active.preset);
  manager.getSnapshot().pages.forEach((p) => {
    if (p.id !== active.id) {
      void refreshThumbnail(p.id);
    }
  });
});

const annotOverlay = createAnnotOverlay(annotLayer, {
  getToolState: () => {
    const snap = manager.getSnapshot();
    return {
      tool: currentAnnotTool,
      color: currentAnnotColor,
      size: Number(sliderAnnotSize.value),
      active: snap.view === 'workspace' && snap.mode === 'annotate' && Boolean(snap.activePageId),
    };
  },
  onCommit: (item) => {
    const active = manager.getActivePage();
    if (!active) return;
    manager.addAnnotation(active.id, item);
  },
  onCreateText: (item) => {
    const active = manager.getActivePage();
    if (!active) return;
    manager.addAnnotation(active.id, item);
  },
  onUpdateText: (id, patch) => {
    const active = manager.getActivePage();
    if (!active) return;
    manager.updateAnnotation(active.id, id, (existing) =>
      existing.kind === 'text' ? { ...existing, ...patch } : existing,
    );
  },
  onDeleteText: (id) => {
    const active = manager.getActivePage();
    if (!active) return;
    manager.removeAnnotation(active.id, id);
  },
  onSelectText: (item) => {
    if (!item) return;
    currentAnnotColor = item.color;
    const mappedSize = Math.max(6, Math.min(48, Math.round(item.fontSize / 1.4)));
    sliderAnnotSize.value = String(mappedSize);
    valAnnotSize.textContent = String(mappedSize);
    for (const btn of swatchButtons) {
      btn.setAttribute('aria-pressed', btn.dataset.annotColor === currentAnnotColor ? 'true' : 'false');
    }
  },
  onTextCommitDone: () => {},
  createId: () => makeId('ann'),
});

const toolButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-annot-tool]'));
const swatchButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-annot-color]'));

function syncAnnotControls(): void {
  for (const btn of toolButtons) {
    btn.setAttribute('aria-pressed', btn.dataset.annotTool === currentAnnotTool ? 'true' : 'false');
  }
  for (const btn of swatchButtons) {
    btn.setAttribute('aria-pressed', btn.dataset.annotColor === currentAnnotColor ? 'true' : 'false');
  }
  annotOverlay.syncTool();
}

toolButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.annotTool as AnnotationTool | undefined;
    if (!tool) return;
    currentAnnotTool = tool;
    syncAnnotControls();
  });
});

swatchButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const color = btn.dataset.annotColor;
    if (!color) return;
    currentAnnotColor = color;
    syncAnnotControls();

    const selectedTextId = annotOverlay.getSelectedTextId();
    const active = manager.getActivePage();
    if (selectedTextId && active) {
      manager.updateAnnotation(active.id, selectedTextId, (item) =>
        item.kind === 'text' ? { ...item, color } : item,
      );
    }
  });
});

sliderAnnotSize.addEventListener('input', () => {
  valAnnotSize.textContent = sliderAnnotSize.value;
  annotOverlay.syncTool();

  const selectedTextId = annotOverlay.getSelectedTextId();
  const active = manager.getActivePage();
  if (selectedTextId && active) {
    const nextFontSize = Math.max(16, Number(sliderAnnotSize.value) * 1.4);
    manager.updateAnnotation(active.id, selectedTextId, (item) =>
      item.kind === 'text' ? { ...item, fontSize: nextFontSize } : item,
    );
  }
});

btnUndoAnnot.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.undoAnnotation(active.id);
});

btnClearAnnot.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.clearAnnotations(active.id);
});

function updateTorchUi(supported: boolean, active: boolean): void {
  torchEnabled = active;
  btnCameraTorch.hidden = !supported;
  btnCameraTorch.setAttribute('aria-pressed', active ? 'true' : 'false');
  btnCameraTorch.textContent = active ? 'Flash On' : 'Flash';
}

function stopCameraStream(): void {
  if (cameraStream) {
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
  }
  cameraVideo.srcObject = null;
  updateTorchUi(false, false);
}

async function openCameraModal(trigger: HTMLElement, mode: IngestMode): Promise<void> {
  const session = ++cameraSession;
  ingestMode = mode;
  cameraTitle.textContent = typeof mode === 'object' ? 'Retake page' : 'Camera';
  lastDialogTrigger = trigger;
  cameraError.hidden = true;
  cameraError.textContent = '';
  btnCaptureFrame.disabled = true;
  updateTorchUi(false, false);
  cameraDialog.showModal();
  if (currentHistoryLayer() === 'drawer') {
    history.replaceState({ scammerLayer: 'camera' satisfies HistoryLayer }, '');
  } else {
    pushHistoryLayer('camera');
  }

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    cameraError.textContent = 'Browser camera is unavailable on this device. Use the Gallery button instead.';
    cameraError.hidden = false;
    return;
  }

  try {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
    } catch {
      if (session !== cameraSession) return;
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
    }
    if (session !== cameraSession) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    cameraStream = stream;
    cameraVideo.srcObject = stream;
    await cameraVideo.play();
    if (session !== cameraSession) return;
    btnCaptureFrame.disabled = false;

    const track = cameraStream.getVideoTracks()[0];
    const caps =
      track && typeof track.getCapabilities === 'function'
        ? (track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean })
        : null;
    updateTorchUi(Boolean(caps?.torch), false);
  } catch {
    if (session !== cameraSession) return;
    stopCameraStream();
    cameraError.textContent = 'Camera permission was denied or no camera was found. You can still choose image files from Gallery.';
    cameraError.hidden = false;
  }
}

function closeCameraUiOnly(): void {
  cameraSession++;
  stopCameraStream();
  if (cameraDialog.open) cameraDialog.close();
  lastDialogTrigger?.focus();
}

function closeCameraModal(): void {
  closeCameraUiOnly();
  popHistoryLayer('camera');
}

btnRetake.addEventListener('click', () => {
  const page = manager.getActivePage();
  if (!page) return;
  if (page.annotations.length && !window.confirm('Replacing this page will remove its annotations. Continue?')) return;
  void openCameraModal(btnRetake, { replacePageId: page.id });
});
btnEmptyCamera.addEventListener('click', () => void openCameraModal(btnEmptyCamera, 'new'));
btnCloseCamera.addEventListener('click', closeCameraModal);
btnCameraTorch.addEventListener('click', async () => {
  const track = cameraStream?.getVideoTracks()[0];
  if (!track) return;
  const next = !torchEnabled;
  try {
    await track.applyConstraints({
      advanced: [{ torch: next } as MediaTrackConstraintSet],
    });
    updateTorchUi(true, next);
  } catch {
    updateTorchUi(false, false);
  }
});
cameraDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeCameraModal();
});

btnCameraFallbackFile.addEventListener('click', () => {
  const targetMode = ingestMode;
  closeCameraModal();
  openFilePicker(targetMode);
});

btnCaptureFrame.addEventListener('click', async () => {
  if (!cameraStream || cameraVideo.videoWidth === 0 || btnCaptureFrame.disabled) return;
  const session = cameraSession;
  btnCaptureFrame.disabled = true;
  const targetMode = ingestMode;
  const c = document.createElement('canvas');
  c.width = cameraVideo.videoWidth;
  c.height = cameraVideo.videoHeight;
  let blob: Blob | null = null;
  try {
    const ctx = c.getContext('2d');
    if (ctx) {
      ctx.drawImage(cameraVideo, 0, 0, c.width, c.height);
      blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
    }
  } catch {
    blob = null;
  } finally {
    c.width = 0;
    c.height = 0;
  }
  if (session !== cameraSession) return;
  if (!blob) {
    cameraError.textContent = 'Could not capture this photo. Try again.';
    cameraError.hidden = false;
    btnCaptureFrame.disabled = false;
    return;
  }
  if (typeof targetMode === 'object') closeCameraModal();
  else closeCameraUiOnly();
  const file = new File([blob], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' });
  await ingestFiles([file], targetMode);
});

function resolveActiveSaveMode(photo: boolean): SaveModeChoice {
  if (photo) return loadSavedSaveMode(IOS_PHOTO_MODE_KEY) === 'quick' ? 'quick' : 'share';
  const tauri = isTauriRuntime();
  if (tauri && isAndroidDevice()) {
    return 'pick';
  }
  const saved = loadSavedSaveMode(SAVE_MODE_STORAGE_KEY);
  if (tauri) {
    return saved === 'quick' ? 'quick' : 'pick';
  }
  if (supportsSaveFilePicker()) {
    return saved === 'pick' ? 'pick' : 'quick';
  }
  if (supportsFileShare()) {
    return saved === 'share' ? 'share' : 'quick';
  }
  return 'quick';
}

function setSaveModeOptions(options: Array<{ value: SaveModeChoice; label: string }>, selected: SaveModeChoice): void {
  exportSaveModeSelect.innerHTML = '';
  for (const item of options) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    exportSaveModeSelect.append(opt);
  }
  exportSaveModeSelect.value = selected;
}

function syncExportSaveLocationUi(photo: boolean): SaveModeChoice {
  const tauri = isTauriRuntime();
  const mode = resolveActiveSaveMode(photo);

  if (photo) {
    exportSaveModeGroup.hidden = false;
    setSaveModeOptions([
      { value: 'share', label: 'Photos / Share' },
      { value: 'quick', label: 'Downloads folder' },
    ], mode);
    exportLocationHint.textContent = photoHint;
    exportLocationHint.hidden = mode !== 'share';
    return mode;
  }

  if (tauri && isAndroidDevice()) {
    exportSaveModeGroup.hidden = true;
    exportLocationHint.textContent = 'Choose any folder on your phone when saving.';
    exportLocationHint.hidden = false;
    return 'pick';
  }

  exportLocationHint.hidden = true;

  if (tauri && isIosDevice()) {
    exportSaveModeGroup.hidden = false;
    setSaveModeOptions(
      [
        { value: 'pick', label: 'Choose folder (Files / iCloud)' },
        { value: 'quick', label: 'On My iPhone > Scammer' },
      ],
      mode,
    );
    return mode;
  }

  if (tauri) {
    exportSaveModeGroup.hidden = false;
    setSaveModeOptions(
      [
        { value: 'pick', label: 'Choose folder' },
        { value: 'quick', label: 'Downloads folder' },
      ],
      mode,
    );
    return mode;
  }

  if (supportsSaveFilePicker()) {
    exportSaveModeGroup.hidden = false;
    setSaveModeOptions(
      [
        { value: 'quick', label: 'Downloads folder' },
        { value: 'pick', label: 'Choose folder' },
      ],
      mode,
    );
    return mode;
  }

  if (supportsFileShare()) {
    exportSaveModeGroup.hidden = false;
    setSaveModeOptions(
      [
        { value: 'quick', label: 'Downloads folder' },
        { value: 'share', label: 'Share / Save to Files' },
      ],
      mode,
    );
    return mode;
  }

  exportSaveModeGroup.hidden = true;
  return 'quick';
}

function syncConfirmExportLabel(
  isPdf: boolean,
  zipOutput: boolean,
  label: string,
  saveMode: SaveModeChoice,
): void {
  const target = isPdf ? 'PDF' : zipOutput ? 'ZIP' : label;
  if (saveMode === 'pick') {
    btnConfirmExport.textContent = `Save ${target}`;
    return;
  }
  if (saveMode === 'share') {
    btnConfirmExport.textContent = `Save / Share ${target}`;
    return;
  }
  btnConfirmExport.textContent = `Download ${target}`;
}

const PAGE_SIZE_SHORT_LABELS: Record<ExportLayoutOptions['pageSize'], string> = {
  auto: 'Original',
  a4: 'A4',
  f4: 'F4',
  letter: 'Letter',
  legal: 'Legal',
  a3: 'A3',
  a5: 'A5',
  a6: 'A6',
  b5: 'B5',
  executive: 'Executive',
  photo_4x6: '4x6',
  square: '1:1',
};

function getExportLayoutOptions(): ExportLayoutOptions {
  return {
    pageSize: (exportPageSizeSelect.value as ExportLayoutOptions['pageSize']) || 'auto',
    orientation: (exportOrientationSelect.value as ExportLayoutOptions['orientation']) || 'auto',
    marginPt: Number(exportMarginSelect.value) || 0,
  };
}

function getExportWatermarkOptions(): WatermarkOptions {
  return {
    watermarkEnabled: exportWatermarkCheck.checked,
    watermarkText: exportWatermarkText.value,
    watermarkOpacity: Number(exportWatermarkOpacity.value) / 100,
    watermarkTiled: exportWatermarkTiled.checked,
  };
}

function getExportPageContentKey(page: ScanPage): string {
  return `${page.id}:${page.rotation}:${page.preset}:${JSON.stringify(page.adjustments)}:${JSON.stringify(page.corners)}:${JSON.stringify(page.annotations)}`;
}

function clearExportPreviewCache(): void {
  if (exportPreviewRaf !== 0) {
    cancelAnimationFrame(exportPreviewRaf);
    exportPreviewRaf = 0;
  }
  exportPreviewSeq += 1;
  for (const c of exportPreviewCache.values()) {
    c.width = 0;
    c.height = 0;
  }
  exportPreviewCache.clear();
  exportPreviewCanvas.width = 0;
  exportPreviewCanvas.height = 0;
  exportPreviewLoading.hidden = true;
  exportPreviewError.hidden = true;
}

function trySeedPreviewFromStage(page: ScanPage, snap: WorkspaceSnapshot, key: string): HTMLCanvasElement | null {
  if (
    page.id !== snap.activePageId ||
    snap.compareOriginal ||
    snap.mode === 'crop' ||
    stageCanvas.width === 0 ||
    stageCanvas.height === 0
  ) {
    return null;
  }
  const scale = Math.min(1, 640 / Math.max(stageCanvas.width, stageCanvas.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(stageCanvas.width * scale));
  c.height = Math.max(1, Math.round(stageCanvas.height * scale));
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(stageCanvas, 0, 0, c.width, c.height);
  exportPreviewCache.set(key, c);
  return c;
}

async function getOrRenderExportPreviewContent(
  page: ScanPage,
  snap: WorkspaceSnapshot,
): Promise<HTMLCanvasElement> {
  const key = getExportPageContentKey(page);
  const cached = exportPreviewCache.get(key);
  if (cached && cached.width > 0 && cached.height > 0) return cached;

  const seeded = trySeedPreviewFromStage(page, snap, key);
  if (seeded) return seeded;

  const canvas = document.createElement('canvas');
  await renderProcessedPage(page, canvas, { maxDim: 640 });
  exportPreviewCache.set(key, canvas);
  return canvas;
}

function populateExportScopeOptions(isPdf: boolean, pageCount: number): void {
  const key = `${isPdf ? 'pdf' : 'img'}:${pageCount}`;
  if (key !== exportScopeKindKey) {
    exportScopeKindKey = key;
    exportScopeSelect.innerHTML = '';
    const choices: Array<{ value: ExportScope; label: string }> = isPdf
      ? [
          { value: 'all', label: `All pages (${pageCount})` },
          { value: 'active', label: 'Active page only' },
          { value: 'custom', label: 'Page range…' },
        ]
      : [
          { value: 'zip', label: `All pages (ZIP)` },
          { value: 'active', label: 'Active page only' },
          { value: 'long', label: 'Stitch into 1 long image' },
          { value: 'custom', label: 'Page range…' },
        ];
    for (const item of choices) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      exportScopeSelect.append(opt);
    }
  }
  exportScopeSelect.value = isPdf ? selectedPdfScope : selectedExportScope;
  exportScopeGroup.hidden = pageCount <= 1;
}

function currentExportScope(): ExportScope {
  return selectedExportFormat === 'pdf' ? selectedPdfScope : selectedExportScope;
}

/** Single source of truth for the pages an export covers, shared by the live preview and the submit flow. */
function resolveExportPages(snap: WorkspaceSnapshot): { pages: ScanPage[]; error: string | null } {
  const active = snap.pages.find((p) => p.id === snap.activePageId) ?? snap.pages[0];
  const scope = currentExportScope();
  if (scope === 'active') return { pages: [active], error: null };
  if (scope !== 'custom') return { pages: snap.pages, error: null };
  const parsed = parsePageRange(selectedPageRange, snap.pages.length);
  if (parsed.error) return { pages: [], error: parsed.error };
  return { pages: parsed.pages.map((i) => snap.pages[i]), error: null };
}

async function renderExportPreviewNow(): Promise<void> {
  if (!exportDialog.open) return;
  const snap = manager.getSnapshot();
  if (snap.pages.length === 0) return;

  const seq = ++exportPreviewSeq;
  const isPdf = selectedExportFormat === 'pdf';
  const resolved = resolveExportPages(snap);
  const pageRangeError = exportPageRangeGroup.hidden ? null : resolved.error;
  const isStitched = !isPdf && selectedExportScope === 'long' && resolved.pages.length > 1;
  const rangeTyped = currentExportScope() === 'custom';
  const targetPages = resolved.pages.length > 0 ? resolved.pages : snap.pages.slice(0, 1);

  exportPreviewPageIdx = Math.max(0, Math.min(targetPages.length - 1, exportPreviewPageIdx));
  exportPreviewStage.dataset.stitched = isStitched ? 'true' : 'false';
  exportPreviewNav.hidden = isStitched || targetPages.length <= 1;
  exportPreviewPageNum.textContent = `${exportPreviewPageIdx + 1} / ${targetPages.length}`;
  btnExportPrev.disabled = exportPreviewPageIdx <= 0;
  btnExportNext.disabled = exportPreviewPageIdx >= targetPages.length - 1;

  const layout = getExportLayoutOptions();
  const watermark = getExportWatermarkOptions();
  const sizeLabel = PAGE_SIZE_SHORT_LABELS[layout.pageSize];
  const previewMaxDim = window.innerWidth < 680 ? 320 : 480;

  exportPreviewError.hidden = true;
  exportPreviewError.textContent = '';
  if (pageRangeError) {
    exportPreviewError.textContent = pageRangeError;
    exportPreviewError.hidden = false;
    exportPreviewLoading.hidden = true;
    exportPreviewMeta.textContent = 'No valid pages selected';
    return;
  }

  const pagesNeeded = isStitched || rangeTyped ? targetPages : [targetPages[exportPreviewPageIdx]];
  const needsAsyncRender = pagesNeeded.some((p) => {
    const k = getExportPageContentKey(p);
    if (exportPreviewCache.has(k)) return false;
    return !trySeedPreviewFromStage(p, snap, k);
  });
  exportPreviewLoading.hidden = !needsAsyncRender;

  try {
    if (isStitched) {
      const renderedCanvases: HTMLCanvasElement[] = [];
      for (const p of targetPages) {
        const c = await getOrRenderExportPreviewContent(p, snap);
        if (seq !== exportPreviewSeq) return;
        renderedCanvases.push(c);
      }
      renderStitchedPreviewCanvas(
        renderedCanvases,
        exportPreviewCanvas,
        layout,
        watermark,
        window.innerWidth < 680 ? 220 : 320,
      );
      exportPreviewMeta.textContent = `${sizeLabel} · ${layout.marginPt} pt · ${targetPages.length} pages stitched`;
    } else {
      const page = targetPages[exportPreviewPageIdx];
      const contentCanvas = await getOrRenderExportPreviewContent(page, snap);
      if (seq !== exportPreviewSeq) return;
      composePageOnSheetCanvas(
        contentCanvas,
        exportPreviewCanvas,
        layout,
        previewMaxDim,
        watermark,
      );
      const rawDims = computeOutputDimensions(page.sourceWidth, page.sourceHeight, page.corners, 1800);
      const swap = page.rotation === 90 || page.rotation === 270;
      const exportW = swap ? rawDims.height : rawDims.width;
      const exportH = swap ? rawDims.width : rawDims.height;
      const exportSheet = computeExportSheetLayout(exportW, exportH, layout, 1800);
      exportPreviewMeta.textContent = isPdf
        ? `${sizeLabel} · ${layout.marginPt} pt · ${exportSheet.sheetWidthPt}x${exportSheet.sheetHeightPt} pt`
        : `${sizeLabel} · ${layout.marginPt} pt · ${exportSheet.sheetWidthPx}x${exportSheet.sheetHeightPx} px`;
    }
  } catch (err) {
    if (seq !== exportPreviewSeq) return;
    exportPreviewError.textContent =
      err instanceof Error ? err.message : 'Could not render export preview.';
    exportPreviewError.hidden = false;
  } finally {
    if (seq === exportPreviewSeq) {
      exportPreviewLoading.hidden = true;
    }
  }
}

function scheduleExportPreview(): void {
  if (!exportDialog.open) return;
  if (exportPreviewRaf !== 0) return;
  exportPreviewRaf = requestAnimationFrame(() => {
    exportPreviewRaf = 0;
    void renderExportPreviewNow();
  });
}

function syncExportDialog(snap: WorkspaceSnapshot, resetFilename = false): void {
  for (const btn of exportFormatButtons) {
    btn.setAttribute('aria-pressed', btn.dataset.exportFormat === selectedExportFormat ? 'true' : 'false');
  }

  const pageCount = snap.pages.length;
  const activeIdx = Math.max(0, snap.pages.findIndex((p) => p.id === snap.activePageId));
  const isPdf = selectedExportFormat === 'pdf';
  const multiImage = !isPdf && pageCount > 1;
  const isLosslessPng = selectedExportFormat === 'png';

  populateExportScopeOptions(isPdf, pageCount);
  exportPdfOptions.hidden = false;
  exportQualityGroup.hidden = false;
  exportQualitySlider.disabled = isLosslessPng;
  exportQualityGroup.classList.toggle('is-lossless', isLosslessPng);
  exportQualityVal.textContent = isLosslessPng ? 'Lossless' : `${exportQualitySlider.value}%`;

  const effectiveScope = isPdf ? selectedPdfScope : selectedExportScope;
  const defaultFilename = swapExportExtension(
    slugifyFilename(snap.documentTitle),
    selectedExportFormat,
    effectiveScope,
    pageCount,
  );
  exportFilenameInput.placeholder = defaultFilename;
  if (resetFilename) {
    exportFilenameInput.value = snap.documentTitle.trim() ? defaultFilename : '';
  } else if (exportFilenameInput.value.trim()) {
    exportFilenameInput.value = swapExportExtension(
      exportFilenameInput.value,
      selectedExportFormat,
      effectiveScope,
      pageCount,
    );
  }

  const label = getFormatLabel(selectedExportFormat);
  if (pageCount !== lastExportPageCount) {
    // A range typed for another document must not silently filter this one.
    lastExportPageCount = pageCount;
    selectedPageRange = '';
    exportPageRangeInput.value = '';
  }
  const isCustom = effectiveScope === 'custom';
  exportPageRangeGroup.hidden = !isCustom || pageCount <= 1;
  if (isCustom && document.activeElement !== exportPageRangeInput) {
    exportPageRangeInput.value = selectedPageRange;
  }

  const resolved = resolveExportPages(snap);
  const rangeOk = !resolved.error;
  exportPageRangeError.hidden = !isCustom || rangeOk;
  exportPageRangeError.textContent = isCustom && !rangeOk ? (resolved.error ?? '') : '';
  exportPageRangeInput.setAttribute('aria-invalid', isCustom && !rangeOk ? 'true' : 'false');

  const selectedCount = resolved.pages.length;

  if (isCustom && !rangeOk) {
    exportSummary.textContent = 'Fix the page range to continue';
  } else if (isCustom) {
    exportSummary.textContent = `${selectedCount} of ${pageCount} pages selected as ${isPdf ? 'PDF' : label}`;
  } else if (isPdf) {
    if (pageCount > 1 && selectedPdfScope === 'active') {
      exportSummary.textContent = `Page ${activeIdx + 1} as PDF locally`;
    } else {
      exportSummary.textContent = `${pageCount} ${pageCount === 1 ? 'page' : 'pages'} ready to export to PDF locally`;
    }
  } else if (multiImage && selectedExportScope === 'zip') {
    exportSummary.textContent = `${pageCount} pages into a ZIP archive (${label})`;
  } else if (multiImage && selectedExportScope === 'long') {
    exportSummary.textContent = `${pageCount} pages stitched into 1 ${label} image`;
  } else {
    exportSummary.textContent = `Page ${activeIdx + 1} as ${label} locally`;
  }

  const photo = isIosPhotoOutput(selectedExportFormat, effectiveScope, selectedCount);
  const saveMode = syncExportSaveLocationUi(photo);
  const zipOutput = !isPdf && effectiveScope !== 'long' && selectedCount > 1;
  if (photo && saveMode === 'share') btnConfirmExport.textContent = `Prepare ${label}`;
  else syncConfirmExportLabel(isPdf, zipOutput, label, saveMode);
  btnConfirmExport.disabled = isCustom && !rangeOk;
  scheduleExportPreview();
}

function openExportModal(): void {
  const snap = manager.getSnapshot();
  if (snap.pages.length === 0) return;
  lastDialogTrigger = btnExport;
  exportPreviewPageIdx = 0;
  syncExportDialog(snap, true);
  exportDialog.showModal();
  pushHistoryLayer('export');
  void renderExportPreviewNow();
}

function closeExportUiOnly(): void {
  if (exportDialog.open) exportDialog.close();
  clearExportPreviewCache();
  lastDialogTrigger?.focus();
}

function closeExportModal(): void {
  closeExportUiOnly();
  popHistoryLayer('export');
}

function renderInstallOptions(): void {
  const ua = navigator.userAgent;
  const ios = isIosDevice();
  const android = isAndroidDevice();
  const manual = byId('install-manual');
  byId('btn-install-android').hidden = !android || ios;
  byId('install-ios').hidden = !ios;
  installPwaCard.hidden = ios || !deferredInstallPrompt;
  manual.hidden = ios || !installPwaCard.hidden;
  if (manual.hidden) return;
  if (android) {
    manual.textContent = 'Or open the browser menu and choose Install app or Add to Home Screen if available.';
  } else if (/Macintosh/.test(ua) && /Version\/.*Safari/.test(ua)) {
    manual.textContent = 'In Safari, choose File > Add to Dock if available. Otherwise, use this tab.';
  } else {
    manual.textContent = 'Look for Install in the address bar or browser menu. If it’s missing, use Scammer in this tab.';
  }
}

function openInstallModal(): void {
  if (installedInThisTab || isInstalledApp()) return;
  renderInstallOptions();
  lastDialogTrigger = btnGetApp;
  installDialog.showModal();
  pushHistoryLayer('install');
}

function closeInstallUiOnly(): void {
  if (installDialog.open) installDialog.close();
  lastDialogTrigger?.focus();
}

function closeInstallModal(): void {
  closeInstallUiOnly();
  popHistoryLayer('install');
}

btnGetApp.addEventListener('click', openInstallModal);
btnCloseInstall.addEventListener('click', closeInstallModal);
installDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeInstallModal();
});
installDialog.addEventListener('click', (e) => {
  if (e.target === installDialog) closeInstallModal();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e as BeforeInstallPromptEvent;
  if (installDialog.open) renderInstallOptions();
});

window.addEventListener('appinstalled', () => {
  installedInThisTab = true;
  deferredInstallPrompt = null;
  if (installDialog.open) closeInstallModal();
  syncRuntimeMode();
  btnGetApp.hidden = true;
  aboutSection.hidden = true;
  siteFooter.hidden = true;
});

btnInstallPwa.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  const prompt = deferredInstallPrompt;
  deferredInstallPrompt = null;
  try {
    await prompt.prompt();
    await prompt.userChoice;
  } catch {
    // Expired prompts fall back to the browser menu.
  }
  if (installDialog.open) {
    renderInstallOptions();
    btnCloseInstall.focus();
  }
});

function openAddPageModal(): void {
  lastDialogTrigger = btnAddPageMobile;
  addPageDialog.showModal();
  pushHistoryLayer('add-page');
}

function closeAddPageUiOnly(): void {
  if (addPageDialog.open) addPageDialog.close();
  lastDialogTrigger?.focus();
}

function closeAddPageModal(): void {
  closeAddPageUiOnly();
  popHistoryLayer('add-page');
}

btnAddPageMobile.addEventListener('click', openAddPageModal);
btnCloseAddPage.addEventListener('click', closeAddPageModal);
addPageDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeAddPageModal();
});
addPageDialog.addEventListener('click', (e) => {
  if (e.target === addPageDialog) closeAddPageModal();
});

btnAddPageCamera.addEventListener('click', () => {
  if (addPageDialog.open) addPageDialog.close();
  if (currentHistoryLayer() === 'add-page') {
    history.replaceState({ scammerLayer: 'workspace' satisfies HistoryLayer }, '');
  }
  void openCameraModal(btnAddPageMobile, 'append');
});

btnAddPagePhotos.addEventListener('click', () => {
  closeAddPageModal();
  openFilePicker('append');
});

btnExport.addEventListener('click', openExportModal);
btnCancelExport.addEventListener('click', closeExportModal);
btnExportBack.addEventListener('click', closeExportModal);
exportDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeExportModal();
});
exportDialog.addEventListener('click', (e) => {
  if (e.target === exportDialog) closeExportModal();
});

exportFormatButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const fmt = btn.dataset.exportFormat as ExportFormat | undefined;
    if (!fmt) return;
    selectedExportFormat = fmt;
    syncExportDialog(manager.getSnapshot(), false);
  });
});

exportScopeSelect.addEventListener('change', () => {
  if (selectedExportFormat === 'pdf') {
    selectedPdfScope = exportScopeSelect.value as PdfExportScope;
  } else {
    selectedExportScope = exportScopeSelect.value as ImageExportScope;
  }
  exportPreviewPageIdx = 0;
  syncExportDialog(manager.getSnapshot(), false);
});

exportPageRangeInput.addEventListener('input', () => {
  selectedPageRange = exportPageRangeInput.value;
  exportPreviewPageIdx = 0;
  syncExportDialog(manager.getSnapshot(), false);
});

exportPageSizeSelect.addEventListener('change', scheduleExportPreview);
exportOrientationSelect.addEventListener('change', scheduleExportPreview);
exportMarginSelect.addEventListener('change', scheduleExportPreview);

exportSaveModeSelect.addEventListener('change', () => {
  const val = exportSaveModeSelect.value;
  if (val === 'quick' || val === 'pick' || val === 'share') {
    const snap = manager.getSnapshot();
    const photo = isIosPhotoOutput(selectedExportFormat, currentExportScope(), resolveExportPages(snap).pages.length);
    persistSaveMode(val, photo ? IOS_PHOTO_MODE_KEY : SAVE_MODE_STORAGE_KEY);
    syncExportDialog(snap, false);
  }
});

exportQualitySlider.addEventListener('input', () => {
  if (selectedExportFormat === 'png') return;
  exportQualityVal.textContent = `${exportQualitySlider.value}%`;
});
exportWatermarkCheck.addEventListener('change', () => {
  exportWatermarkFields.hidden = !exportWatermarkCheck.checked;
  scheduleExportPreview();
});
exportWatermarkText.addEventListener('input', scheduleExportPreview);
exportWatermarkOpacity.addEventListener('input', () => {
  exportWatermarkOpacityVal.textContent = `${exportWatermarkOpacity.value}%`;
  scheduleExportPreview();
});
exportWatermarkTiled.addEventListener('change', scheduleExportPreview);

btnExportPrev.addEventListener('click', () => {
  if (exportPreviewPageIdx <= 0) return;
  exportPreviewPageIdx -= 1;
  void renderExportPreviewNow();
});

btnExportNext.addEventListener('click', () => {
  exportPreviewPageIdx += 1;
  void renderExportPreviewNow();
});

exportForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (exportInProgress || !exportDialog.open) return;
  const snap = manager.getSnapshot();
  if (snap.pages.length === 0) return;

  const format = selectedExportFormat;
  const scope = currentExportScope();
  const resolved = resolveExportPages(snap);
  if (resolved.error || resolved.pages.length === 0) {
    manager.setError(resolved.error ?? 'No pages selected to export.');
    return;
  }
  const exportPages = resolved.pages;
  // Any multi-page image export packs into a ZIP, unless one stitched image was requested.
  const isZipMulti = format !== 'pdf' && scope !== 'long' && exportPages.length > 1;
  const photo = isIosPhotoOutput(format, scope, exportPages.length);
  const saveMode = resolveActiveSaveMode(photo);
  const filename = swapExportExtension(
    exportFilenameInput.value.trim() || slugifyFilename(snap.documentTitle),
    format,
    isZipMulti ? 'zip' : scope,
    exportPages.length,
  );
  const layout = getExportLayoutOptions();
  const quality = Number(exportQualitySlider.value) / 100;
  const watermark = getExportWatermarkOptions();

  exportInProgress = true;
  try {
    let prePickedHandle: SaveFileHandleLike | null = null;
    const picker = (window as WindowWithSavePicker).showSaveFilePicker;
    if (!isTauriRuntime() && saveMode === 'pick' && typeof picker === 'function') {
      const targetMime = format === 'pdf' ? 'application/pdf' : isZipMulti ? 'application/zip' : getFormatMime(format);
      try {
        prePickedHandle = await picker({
          suggestedName: filename,
          types: buildPickerTypes(filename, targetMime),
        });
      } catch (err) {
        if (isAbortError(err)) {
          closeExportModal();
          return;
        }
        prePickedHandle = null;
      }
    }

    closeExportModal();
    if (format === 'pdf') {
      const pdfPages = exportPages;
      manager.setLoading(`Building PDF (${pdfPages.length} ${pdfPages.length === 1 ? 'page' : 'pages'})...`);
      const options: PdfExportOptions = {
        ...DEFAULT_PDF_OPTIONS,
        filename,
        ...layout,
        jpegQuality: quality,
        ...watermark,
      };
      const rendered = [];
      for (const page of pdfPages) {
        rendered.push(await renderPageForPdfExport(page, options));
      }
      const pdfBytes = await exportPagesToPdfAccelerated(rendered, options);
      const pdfBlob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
      await triggerDownload(pdfBlob, options.filename, saveMode, prePickedHandle);
      return;
    }

    const label = getFormatLabel(format);
    if (isZipMulti) {
      manager.setLoading(`Preparing ${label} ZIP (${exportPages.length} pages)...`);
      const stem = stripExportExtension(filename);
      const entries = [];
      for (let i = 0; i < exportPages.length; i++) {
        const rendered = await renderPageToImageBlob(exportPages[i], format, {
          maxDim: 1800,
          quality,
          layout,
          watermark,
        });
        entries.push({
          name: buildZipPageFilename(stem, i + 1, exportPages.length, format),
          data: new Uint8Array(await rendered.blob.arrayBuffer()),
        });
      }
      const zipBytes = buildStoreZip(entries);
      const zipBlob = new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' });
      await triggerDownload(zipBlob, filename, saveMode, prePickedHandle);
      return;
    }

    const stitch = scope === 'long' && exportPages.length > 1;
    manager.setLoading(stitch ? `Stitching ${exportPages.length} pages into ${label}...` : `Preparing ${label} file...`);
    const options = { quality, layout, watermark };
    const { blob } = stitch
      ? await renderPagesToLongImageBlob(exportPages, format, options)
      : await renderPageToImageBlob(exportPages[0], format, { ...options, maxDim: 1800 });
    const type = blob.type || getFormatMime(format);
    if (photo && saveMode === 'share') {
      const current = manager.getSnapshot();
      if (current.view !== 'workspace' || current.documentId !== snap.documentId) return;
      showExportDone(photoHint, new File([blob], filename, { type }));
      return;
    }
    await triggerDownload(blob.type ? blob : new Blob([blob], { type }), filename, saveMode, prePickedHandle);
  } catch (err) {
    manager.setError(err instanceof Error ? err.message : 'Failed to export document.');
  } finally {
    exportInProgress = false;
    manager.setLoading(null);
  }
});

function getStagePreviewMaxDim(): number {
  return typeof window !== 'undefined' && window.innerWidth < 680 ? 1080 : 1400;
}

function getCropSourceMaxDim(): number {
  return typeof window !== 'undefined' && window.innerWidth < 680 ? 960 : 1280;
}

function renderPageList(snap: WorkspaceSnapshot): void {
  const listKey = `${snap.activePageId ?? ''}|${snap.pages
    .map((p) => `${p.id}:${p.thumbnailDataUrl?.length ?? 0}:${p.thumbnailDataUrl?.slice(-24) ?? ''}`)
    .join('|')}`;
  if (listKey === lastPageListKey) return;
  lastPageListKey = listKey;

  const structureKey = snap.pages.map((p) => p.id).join('|');
  if (structureKey === lastPageStructureKey && pageList.children.length === snap.pages.length) {
    snap.pages.forEach((page, index) => {
      const li = pageList.children[index] as HTMLLIElement;
      li.dataset.active = page.id === snap.activePageId ? 'true' : 'false';
      const img = li.querySelector<HTMLImageElement>('.page-thumb');
      const nextSrc = page.thumbnailDataUrl || './logo.png';
      if (img && img.dataset.thumbKey !== `${nextSrc.length}:${nextSrc.slice(-32)}`) {
        img.dataset.thumbKey = `${nextSrc.length}:${nextSrc.slice(-32)}`;
        img.src = nextSrc;
      }
    });
    return;
  }

  lastPageStructureKey = structureKey;
  pageList.innerHTML = '';
  snap.pages.forEach((page, index) => {
    const li = document.createElement('li');
    li.className = 'page-card';
    li.dataset.active = page.id === snap.activePageId ? 'true' : 'false';

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'page-select-btn';
    selectBtn.setAttribute('aria-label', `Select page ${index + 1}`);

    const img = document.createElement('img');
    img.className = 'page-thumb';
    img.width = 140;
    img.height = 186;
    img.alt = `Page ${index + 1} preview`;
    const initialSrc = page.thumbnailDataUrl || './logo.png';
    img.dataset.thumbKey = `${initialSrc.length}:${initialSrc.slice(-32)}`;
    img.src = initialSrc;

    const metaPill = document.createElement('span');
    metaPill.className = 'page-num-pill';
    metaPill.textContent = String(index + 1).padStart(2, '0');

    selectBtn.append(img, metaPill);
    selectBtn.addEventListener('click', () => {
      manager.selectPage(page.id);
      if (pageRail.dataset.open === 'true') setDrawerOpen(false);
    });

    const actions = document.createElement('div');
    actions.className = 'page-card-actions';

    const btnUp = document.createElement('button');
    btnUp.type = 'button';
    btnUp.className = 'btn btn-small btn-secondary';
    btnUp.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M10 15V5M5.5 9.5 10 5l4.5 4.5"/></svg>';
    btnUp.disabled = index === 0;
    btnUp.title = 'Move up';
    btnUp.setAttribute('aria-label', `Move page ${index + 1} up`);
    btnUp.addEventListener('click', () => manager.movePage(page.id, -1));

    const btnDown = document.createElement('button');
    btnDown.type = 'button';
    btnDown.className = 'btn btn-small btn-secondary';
    btnDown.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M10 5v10M5.5 10.5 10 15l4.5-4.5"/></svg>';
    btnDown.disabled = index === snap.pages.length - 1;
    btnDown.title = 'Move down';
    btnDown.setAttribute('aria-label', `Move page ${index + 1} down`);
    btnDown.addEventListener('click', () => manager.movePage(page.id, 1));

    const btnDup = document.createElement('button');
    btnDup.type = 'button';
    btnDup.className = 'btn btn-small btn-secondary';
    btnDup.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><rect x="7" y="7" width="9" height="9"/><path d="M13 7V4H4v9h3"/></svg>';
    btnDup.title = 'Duplicate';
    btnDup.setAttribute('aria-label', `Duplicate page ${index + 1}`);
    btnDup.addEventListener('click', () => manager.duplicatePage(page.id, () => makeId('page')));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-small btn-danger-outline';
    btnDel.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M5.5 5.5 14.5 14.5M14.5 5.5 5.5 14.5"/></svg>';
    btnDel.title = 'Delete';
    btnDel.setAttribute('aria-label', `Delete page ${index + 1}`);
    btnDel.addEventListener('click', () => {
      manager.deletePage(page.id);
      clearDecodedSourceCache(new Set(manager.getSnapshot().pages.map((p) => p.source)));
    });

    actions.append(btnUp, btnDown, btnDup, btnDel);
    li.append(selectBtn, actions);
    pageList.appendChild(li);
  });
}

function renderAnnotationList(page: ScanPage): void {
  const listKey = `${page.id}:${JSON.stringify(page.annotations)}`;
  if (listKey === lastAnnotListKey) return;
  lastAnnotListKey = listKey;

  annotList.innerHTML = '';
  btnUndoAnnot.disabled = page.annotations.length === 0;
  btnClearAnnot.disabled = page.annotations.length === 0;

  page.annotations.forEach((ann, idx) => {
    const li = document.createElement('li');
    li.className = 'annot-item';
    const firstLine = ann.kind === 'text' ? ann.text.trim().split('\n')[0] : '';
    const label =
      ann.kind === 'redact'
        ? `Redaction #${idx + 1}`
        : ann.kind === 'ink'
          ? `Ink #${idx + 1}`
          : firstLine
            ? `"${firstLine}"`
            : 'New text';

    if (ann.kind === 'text') {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'annot-item-jump';
      jumpBtn.textContent = label;
      jumpBtn.setAttribute('aria-label', `Edit ${label}`);
      jumpBtn.addEventListener('click', () => {
        currentAnnotTool = 'text';
        syncAnnotControls();
        if (manager.getSnapshot().mode !== 'annotate') {
          manager.setMode('annotate');
        }
        annotOverlay.focusTextById(ann.id, true);
      });
      li.appendChild(jumpBtn);
    } else {
      const span = document.createElement('span');
      span.textContent = label;
      li.appendChild(span);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-small btn-danger-outline';
    delBtn.textContent = 'Delete';
    delBtn.setAttribute('aria-label', `Delete ${label}`);
    delBtn.addEventListener('click', () => {
      manager.removeAnnotation(page.id, ann.id);
    });

    li.appendChild(delBtn);
    annotList.appendChild(li);
  });
}

async function pumpStageRender(): Promise<void> {
  if (stageRendering) return;
  stageRendering = true;
  stageCanvas.dataset.busy = 'true';
  try {
    while (pendingStageSnap) {
      const next = pendingStageSnap;
      pendingStageSnap = null;
      await renderActiveStage(next);
    }
  } finally {
    stageRendering = false;
    stageCanvas.dataset.busy = 'false';
  }
}

function scheduleStageRender(snap: WorkspaceSnapshot): void {
  pendingStageSnap = snap;
  stageCanvas.dataset.busy = 'true';
  if (!stageRendering) {
    void pumpStageRender();
  }
}

async function renderActiveStage(snap: WorkspaceSnapshot): Promise<void> {
  const active = snap.pages.find((p) => p.id === snap.activePageId) ?? null;
  if (!active || snap.view === 'home') {
    lastStageKey = '';
    lastBaseStageKey = '';
    lastCropSourceKey = '';
    delete stageCanvas.dataset.renderedPreset;
    stageCanvas.width = 0;
    stageCanvas.height = 0;
    baseStageCanvas.width = 0;
    baseStageCanvas.height = 0;
    cropOverlay.update(createInsetQuad(), stageCanvas, false);
    annotOverlay.setVisible(false);
    return;
  }

  const stageKey = JSON.stringify({
    view: snap.view,
    id: active.id,
    mode: snap.mode,
    cmp: snap.compareOriginal,
    rot: active.rotation,
    pre: active.preset,
    adj: active.adjustments,
    crn: active.corners,
    ann: active.annotations,
  });
  if (stageKey === lastStageKey) return;
  lastStageKey = stageKey;

  if (snap.mode !== 'crop') {
    cropOverlay.update(active.corners, stageCanvas, false, active.rotation);
    lastCropSourceKey = '';
  }

  const seq = ++renderSeq;
  if (snap.mode === 'crop') {
    delete stageCanvas.dataset.renderedPreset;
    annotOverlay.setVisible(false);
    lastBaseStageKey = '';
    baseStageCanvas.width = 0;
    baseStageCanvas.height = 0;
    const cropSourceKey = `${active.id}:${active.rotation}:${active.sourceId}`;
    if (cropSourceKey !== lastCropSourceKey || stageCanvas.width === 0) {
      await renderSourcePreview(active, stageCanvas, active.rotation, getCropSourceMaxDim());
      if (seq !== renderSeq) return;
      lastCropSourceKey = cropSourceKey;
    }
    cropOverlay.update(active.corners, stageCanvas, true, active.rotation);
  } else {
    const stageMaxDim = getStagePreviewMaxDim();
    const baseKey = JSON.stringify({
      id: active.id,
      cmp: snap.compareOriginal,
      rot: active.rotation,
      pre: active.preset,
      adj: active.adjustments,
      crn: active.corners,
      dim: stageMaxDim,
    });
    if (baseKey !== lastBaseStageKey || baseStageCanvas.width === 0) {
      lastBaseStageKey = '';
      await renderProcessedPage(active, baseStageCanvas, {
        maxDim: stageMaxDim,
        compareOriginal: snap.compareOriginal,
        skipAnnotations: true,
      });
      if (seq !== renderSeq) return;
      lastBaseStageKey = baseKey;
    }

    stageCanvas.width = baseStageCanvas.width;
    stageCanvas.height = baseStageCanvas.height;
    const ctx = stageCanvas.getContext('2d');
    const isAnnotate = snap.mode === 'annotate';
    if (ctx && baseStageCanvas.width > 0 && baseStageCanvas.height > 0) {
      ctx.drawImage(baseStageCanvas, 0, 0);
      drawAnnotationsOnContext(ctx, active.annotations, stageCanvas.width, stageCanvas.height, {
        skipText: isAnnotate,
      });
    }
    stageCanvas.dataset.renderedPreset = snap.compareOriginal ? 'original' : active.preset;
    const textItems = active.annotations.filter((a): a is TextAnnotation => a.kind === 'text');
    annotOverlay.syncTextItems(isAnnotate ? textItems : []);
    annotOverlay.setVisible(isAnnotate);

    if (!snap.compareOriginal && stageCanvas.width > 0 && stageCanvas.height > 0) {
      const liveThumb = generateThumbnailFromCanvas(stageCanvas, 180);
      if (liveThumb && liveThumb !== active.thumbnailDataUrl) {
        manager.updatePage(active.id, () => ({ thumbnailDataUrl: liveThumb }));
      }
    }

    if (snap.mode === 'filter') {
      requestAnimationFrame(() => {
        const latest = manager.getSnapshot();
        const latestActive = latest.pages.find((p) => p.id === latest.activePageId);
        if (latest.view === 'workspace' && latest.mode === 'filter' && latestActive) {
          void refreshFilterPreviews(latestActive);
        }
      });
    }
  }
}

const filterLabelById = new Map<FilterPreset, string>(FILTER_META.map((m) => [m.id, m.label]));

function describePageCropStatus(
  page: ScanPage,
  dispW: number,
  dispH: number,
): { detected: boolean; cropText: string; scanText: string } {
  const detected = page.detectionConfidence === 'detected';
  const full = isFullFrameQuad(page.corners);
  const source = page.cropSource ?? (detected ? 'auto' : 'manual');
  const presetLabel = filterLabelById.get(page.preset) ?? 'Smart HD';

  let shortCrop: string;
  let cropText: string;
  if (detected) {
    shortCrop = full ? 'Auto full' : 'Auto crop';
    cropText = full ? `Auto full page (${dispW}x${dispH})` : `Auto edges (${dispW}x${dispH})`;
  } else if (source === 'auto') {
    shortCrop = 'Auto full';
    cropText = `Auto · Full frame (${dispW}x${dispH})`;
  } else if (source === 'full') {
    shortCrop = 'Full frame';
    cropText = `Full frame (${dispW}x${dispH})`;
  } else {
    shortCrop = 'Manual crop';
    cropText = `Manual (${dispW}x${dispH})`;
  }

  return {
    detected,
    cropText,
    scanText: `${shortCrop} · ${presetLabel}`,
  };
}

function isFullFrameQuad(corners: Quad): boolean {
  return (
    Math.abs(corners[0].x) <= 0.005 &&
    Math.abs(corners[0].y) <= 0.005 &&
    Math.abs(corners[1].x - 1) <= 0.005 &&
    Math.abs(corners[1].y) <= 0.005 &&
    Math.abs(corners[2].x - 1) <= 0.005 &&
    Math.abs(corners[2].y - 1) <= 0.005 &&
    Math.abs(corners[3].x) <= 0.005 &&
    Math.abs(corners[3].y - 1) <= 0.005
  );
}

manager.subscribe((snap) => {
  if (document.activeElement !== docTitleInput && docTitleInput.value !== snap.documentTitle) {
    docTitleInput.value = snap.documentTitle;
  }
  if (lastRenderedTheme !== snap.theme) {
    lastRenderedTheme = snap.theme;
    const isDark = snap.theme === 'dark';
    btnTheme.setAttribute('aria-pressed', isDark ? 'true' : 'false');
    btnTheme.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
    themeIcon.innerHTML = isDark
      ? '<circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4"/>'
      : '<path d="M14.8 12.6A5.8 5.8 0 0 1 7.4 5.2a6 6 0 1 0 7.4 7.4z"/>';
  }

  const hasPages = snap.pages.length > 0;
  const inWorkspace = hasPages && snap.view === 'workspace';
  const installedApp = installedInThisTab || isInstalledApp();
  document.body.dataset.view = inWorkspace ? 'workspace' : 'home';
  docTitleField.hidden = !inWorkspace;
  btnGetApp.hidden = inWorkspace || installedApp;
  btnExport.hidden = !inWorkspace;
  const busy = exportInProgress || !!snap.loadingLabel;
  btnExport.disabled = !inWorkspace || busy;
  for (const button of [btnEmptyUpload, btnEmptyCamera, btnAddPage, btnAddCamera, btnAddPageMobile, btnRetake]) {
    button.disabled = busy;
  }
  btnPagesDrawer.textContent = `Pages (${snap.pages.length})`;
  btnPagesDrawer.hidden = !inWorkspace;
  pageCountBadge.textContent = String(snap.pages.length);

  if (snap.errorMessage) {
    errorMessage.textContent = snap.errorMessage;
    errorBanner.hidden = false;
  } else {
    errorBanner.hidden = true;
  }

  if (snap.loadingLabel) {
    loadingMessage.textContent = snap.loadingLabel;
    loadingBanner.hidden = false;
  } else {
    loadingBanner.hidden = true;
  }

  emptyState.hidden = inWorkspace;
  aboutSection.hidden = inWorkspace || installedApp;
  siteFooter.hidden = inWorkspace || installedApp;
  workspaceShell.hidden = !inWorkspace;

  if (!inWorkspace) {
    renderHistoryList();
    if (pageList.childElementCount) {
      pageList.replaceChildren();
      lastPageListKey = '';
    }
    setDrawerOpenUi(false);
    if (!hasPages && currentHistoryLayer() === 'workspace') {
      popHistoryLayer('workspace');
    }
    scheduleStageRender(snap);
  } else {
    renderPageList(snap);

    tabCrop.setAttribute('aria-selected', snap.mode === 'crop' ? 'true' : 'false');
    tabFilter.setAttribute('aria-selected', snap.mode === 'filter' ? 'true' : 'false');
    tabAnnotate.setAttribute('aria-selected', snap.mode === 'annotate' ? 'true' : 'false');

    panelCrop.hidden = snap.mode !== 'crop';
    panelFilter.hidden = snap.mode !== 'filter';
    panelAnnotate.hidden = snap.mode !== 'annotate';

    btnCompare.hidden = snap.mode === 'crop';
    btnCompare.setAttribute('aria-pressed', snap.compareOriginal ? 'true' : 'false');

    const active = snap.pages.find((p) => p.id === snap.activePageId);
    if (active) {
      const swapDims = active.rotation === 90 || active.rotation === 270;
      const dispW = swapDims ? active.sourceHeight : active.sourceWidth;
      const dispH = swapDims ? active.sourceWidth : active.sourceHeight;
      const status = describePageCropStatus(active, dispW, dispH);
      cropStatus.dataset.detected = status.detected ? 'true' : 'false';
      cropStatusText.textContent = status.cropText;
      scanStatus.dataset.detected = status.detected ? 'true' : 'false';
      scanStatusText.textContent = status.scanText;

      for (const [presetId, btn] of filterButtons.entries()) {
        btn.setAttribute('aria-pressed', active.preset === presetId ? 'true' : 'false');
      }
      sliderBrightness.value = String(active.adjustments.brightness);
      valBrightness.textContent = String(active.adjustments.brightness);
      sliderContrast.value = String(active.adjustments.contrast);
      valContrast.textContent = String(active.adjustments.contrast);
      sliderSharpness.value = String(active.adjustments.sharpness);
      valSharpness.textContent = String(active.adjustments.sharpness);

      renderAnnotationList(active);
    }
    scheduleStageRender(snap);
  }

  const persistKey = snap.documentId ? buildPersistContentKey(snap) : '';
  if (persistKey && persistKey !== lastPersistedContentKey) {
    if (persistTimer !== null) window.clearTimeout(persistTimer);
    if (!hasPages) {
      // Starting a new document would cancel a delayed deletion.
      persistTimer = null;
      persistSnapshotNow(snap);
      return;
    }
    persistTimer = window.setTimeout(() => {
      persistTimer = null;
      persistSnapshotNow(snap);
    }, 800);
  }
});

window.addEventListener('popstate', () => {
  if (suppressPopCount > 0) {
    suppressPopCount -= 1;
    return;
  }
  if (cameraDialog.open) {
    closeCameraUiOnly();
    return;
  }
  if (addPageDialog.open) {
    closeAddPageUiOnly();
    return;
  }
  if (installDialog.open) {
    closeInstallUiOnly();
    return;
  }
  if (exportDoneDialog.open) {
    closeExportDoneUiOnly();
    return;
  }
  if (exportDialog.open) {
    closeExportUiOnly();
    return;
  }
  if (pageRail.dataset.open === 'true') {
    setDrawerOpenUi(false);
    return;
  }
  if (manager.getSnapshot().view === 'workspace') {
    returnToHomeUiOnly();
  }
});

syncAnnotControls();

let availableUpdateVersion = '';
let waitingSw: ServiceWorker | null = null;

function promptPwaUpdate(worker: ServiceWorker): void {
  waitingSw = worker;
  updateMessage.textContent = 'A new version of Scammer is ready.';
  btnDownloadUpdate.textContent = 'Reload';
  btnDownloadUpdate.href = '#reload';
  btnDownloadUpdate.removeAttribute('target');
  updateBanner.hidden = false;
}

async function runSilentUpdateCheck(): Promise<void> {
  const res = await checkForAppUpdate();
  if (res.status !== 'update-available') return;
  availableUpdateVersion = res.release.version;
  if (getDismissedUpdateVersion() === res.release.version) return;
  updateMessage.textContent = `Update ${res.release.tagName} is available (installed v${res.currentVersion}).`;
  btnDownloadUpdate.href = nativeUpdateUrl(res.release);
  btnDownloadUpdate.textContent = btnDownloadUpdate.href === res.release.releaseUrl ? 'View release' : 'Get update';
  updateBanner.hidden = false;
}

btnDismissUpdate.addEventListener('click', () => {
  if (availableUpdateVersion) {
    setDismissedUpdateVersion(availableUpdateVersion);
  }
  updateBanner.hidden = true;
});

footerAboutLink.addEventListener('click', (e) => {
  e.preventDefault();
  aboutDisclosure.open = true;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  aboutDisclosure.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
});

btnAboutStart.addEventListener('click', () => {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  dropzone.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
  btnEmptyCamera.focus({ preventScroll: true });
});

btnDownloadUpdate.addEventListener('click', (e) => {
  if (waitingSw && !isTauriRuntime()) {
    e.preventDefault();
    const targetSw = waitingSw;
    waitingSw = null;
    btnDownloadUpdate.setAttribute('aria-busy', 'true');
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      () => {
        window.location.reload();
      },
      { once: true },
    );
    targetSw.postMessage({ type: 'SKIP_WAITING' });
    return;
  }
  if (!isTauriRuntime()) return;
  e.preventDefault();
  void openExternalUrlNative(btnDownloadUpdate.href).catch(() => {
    manager.setError('Could not open the download link.');
  });
});

void initRustEngine().then((kind) => {
  document.documentElement.dataset.engine = kind;
  syncRuntimeMode();
  const installed = installedInThisTab || isInstalledApp();
  const inWorkspace = document.body.dataset.view === 'workspace';
  btnGetApp.hidden = inWorkspace || installed;
  aboutSection.hidden = inWorkspace || installed;
  siteFooter.hidden = inWorkspace || installed;
});

if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const mql = window.matchMedia('(display-mode: standalone)');
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', () => {
      syncRuntimeMode();
      const installed = installedInThisTab || isInstalledApp();
      const inWorkspace = document.body.dataset.view === 'workspace';
      btnGetApp.hidden = inWorkspace || installed;
      aboutSection.hidden = inWorkspace || installed;
      siteFooter.hidden = inWorkspace || installed;
    });
  }
}

if (
  typeof window !== 'undefined' &&
  import.meta.env.PROD &&
  !isTauriRuntime() &&
  'serviceWorker' in navigator &&
  window.location.protocol.startsWith('http')
) {
  window.addEventListener('load', () => {
    const base = import.meta.env.BASE_URL || './';
    const swUrl = `${base.endsWith('/') ? base : `${base}/`}sw.js`;
    void navigator.serviceWorker
      .register(swUrl)
      .then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          promptPwaUpdate(reg.waiting);
        }
        reg.addEventListener('updatefound', () => {
          const sw = reg.installing;
          if (!sw) return;
          sw.addEventListener('statechange', () => {
            if (sw.state === 'installed' && navigator.serviceWorker.controller) {
              promptPwaUpdate(sw);
            }
          });
        });
      })
      .catch(() => {
        // Offline cache registration is optional; scanning works regardless.
      });
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPendingPersistence);
}

void listSavedDocumentSummaries().then((docs) => {
  savedDocs = docs;
  renderHistoryList();
});

if (shouldAutoCheckUpdates()) {
  window.setTimeout(() => {
    void runSilentUpdateCheck();
  }, 1200);
}
