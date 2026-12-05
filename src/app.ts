import { createAnnotOverlay } from './annotOverlay';
import {
  drawAnnotationsOnContext,
  generateFilterPreviews,
  generatePageThumbnail,
  renderPageForPdfExport,
  renderPagesToLongImageBlob,
  renderPageToImageBlob,
  renderProcessedPage,
  renderSourcePreview,
} from './canvasPipeline';
import { createCropOverlay } from './cropOverlay';
import { DocumentManager, type WorkspaceSnapshot } from './documentManager';
import {
  buildStoreZip,
  buildZipPageFilename,
  getFormatLabel,
  getFormatMime,
  stripExportExtension,
  swapExportExtension,
} from './exportFormats';
import { createInsetQuad } from './geometry';
import {
  detectDocumentCornersAccelerated,
  exportPagesToPdfAccelerated,
  initRustEngine,
  isTauriRuntime,
  openExternalUrlNative,
  saveExportFileNative,
} from './rustEngine';
import {
  APP_VERSION,
  checkForAppUpdate,
  getDismissedUpdateVersion,
  setDismissedUpdateVersion,
  shouldAutoCheckUpdates,
} from './updateChecker';
import {
  buildScanPage,
  createSampleDocumentFile,
  decodeImageFile,
  loadSavedWorkspace,
  loadThemePreference,
  saveThemePreference,
  saveWorkspace,
} from './storage';
import {
  DEFAULT_ADJUSTMENTS,
  DEFAULT_PDF_OPTIONS,
  FILTER_META,
  type AnnotationItem,
  type AnnotationTool,
  type ExportFormat,
  type FilterPreset,
  type ImageExportScope,
  type PdfExportOptions,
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
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function slugifyFilename(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'dokumen-pindai';
}

async function triggerDownload(blob: Blob, filename: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const savedPath = await saveExportFileNative(bytes, filename);
      if (savedPath) {
        showExportDone(`Tersimpan di: ${savedPath}`);
        return;
      }
    } catch (err) {
      manager.setError(err instanceof Error ? err.message : 'Gagal menyimpan file ke penyimpanan perangkat.');
      return;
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
  showExportDone(`Berhasil diunduh: ${filename}`);
}

const initialTheme = loadThemePreference();
document.documentElement.dataset.theme = initialTheme;

const manager = new DocumentManager({ theme: initialTheme });

const btnBrandHome = byId<HTMLButtonElement>('btn-brand-home');
const btnHome = byId<HTMLButtonElement>('btn-home');
const docTitleField = byId<HTMLDivElement>('doc-title-field');
const docTitleInput = byId<HTMLInputElement>('doc-title-input');
const fileInput = byId<HTMLInputElement>('file-input');
const btnImport = byId<HTMLButtonElement>('btn-import');
const btnCamera = byId<HTMLButtonElement>('btn-camera');
const btnExport = byId<HTMLButtonElement>('btn-export');
const btnTheme = byId<HTMLButtonElement>('btn-theme');
const themeIcon = document.getElementById('theme-icon') as unknown as SVGSVGElement;
const btnPagesDrawer = byId<HTMLButtonElement>('btn-pages-drawer');
const btnCloseDrawer = byId<HTMLButtonElement>('btn-close-drawer');
const drawerBackdrop = byId<HTMLDivElement>('drawer-backdrop');
const pageRail = byId<HTMLElement>('page-rail');
const pageList = byId<HTMLUListElement>('page-list');
const pageCountBadge = byId<HTMLSpanElement>('page-count-badge');
const btnAddPage = byId<HTMLButtonElement>('btn-add-page');

const errorBanner = byId<HTMLDivElement>('error-banner');
const errorMessage = byId<HTMLSpanElement>('error-message');
const btnDismissError = byId<HTMLButtonElement>('btn-dismiss-error');
const loadingBanner = byId<HTMLDivElement>('loading-banner');
const loadingMessage = byId<HTMLSpanElement>('loading-message');
const exportDoneBanner = byId<HTMLDivElement>('export-done-banner');
const exportDoneMessage = byId<HTMLSpanElement>('export-done-message');
const btnExportGoHome = byId<HTMLButtonElement>('btn-export-go-home');
const btnDismissExportDone = byId<HTMLButtonElement>('btn-dismiss-export-done');
const updateBanner = byId<HTMLDivElement>('update-banner');
const updateMessage = byId<HTMLSpanElement>('update-message');
const btnDownloadUpdate = byId<HTMLAnchorElement>('btn-download-update');
const btnDismissUpdate = byId<HTMLButtonElement>('btn-dismiss-update');

const emptyState = byId<HTMLElement>('empty-state');
const homeResumeBar = byId<HTMLDivElement>('home-resume-bar');
const resumeDocTitle = byId<HTMLElement>('resume-doc-title');
const resumePageCount = byId<HTMLSpanElement>('resume-page-count');
const btnResumeWorkspace = byId<HTMLButtonElement>('btn-resume-workspace');
const btnNewSession = byId<HTMLButtonElement>('btn-new-session');
const dropzone = byId<HTMLDivElement>('dropzone');
const engineStatus = byId<HTMLDivElement>('engine-status');
const engineStatusText = byId<HTMLSpanElement>('engine-status-text');
const btnCheckUpdate = byId<HTMLButtonElement>('btn-check-update');
const appVersionLabel = byId<HTMLSpanElement>('app-version-label');
const updateCheckLabel = byId<HTMLSpanElement>('update-check-label');
const btnEmptyUpload = byId<HTMLButtonElement>('btn-empty-upload');
const btnEmptyCamera = byId<HTMLButtonElement>('btn-empty-camera');
const btnEmptySample = byId<HTMLButtonElement>('btn-empty-sample');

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
const btnAnnotCenter = byId<HTMLButtonElement>('btn-annot-center');
const btnUndoAnnot = byId<HTMLButtonElement>('btn-undo-annot');
const btnClearAnnot = byId<HTMLButtonElement>('btn-clear-annot');
const annotList = byId<HTMLUListElement>('annot-list');

const cameraDialog = byId<HTMLDialogElement>('camera-dialog');
const cameraVideo = byId<HTMLVideoElement>('camera-video');
const cameraError = byId<HTMLParagraphElement>('camera-error');
const btnCloseCamera = byId<HTMLButtonElement>('btn-close-camera');
const btnCaptureFrame = byId<HTMLButtonElement>('btn-capture-frame');
const btnCameraFallbackFile = byId<HTMLButtonElement>('btn-camera-fallback-file');

const exportDialog = byId<HTMLDialogElement>('export-dialog');
const exportForm = byId<HTMLFormElement>('export-form');
const exportSummary = byId<HTMLParagraphElement>('export-summary');
const exportFormatButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-export-format]'));
const exportScopeGroup = byId<HTMLDivElement>('export-scope-group');
const exportScopeSelect = byId<HTMLSelectElement>('export-scope');
const exportFilenameInput = byId<HTMLInputElement>('export-filename');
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

let selectedExportFormat: ExportFormat = 'pdf';
let selectedExportScope: ImageExportScope = 'active';

let currentAnnotTool: AnnotationTool = 'redact';
let currentAnnotColor = '#181A19';
let cameraStream: MediaStream | null = null;
let lastDialogTrigger: HTMLElement | null = null;
let renderSeq = 0;
let previewSeq = 0;
let lastStageKey = '';
let lastBaseStageKey = '';
let lastPreviewKey = '';
let persistTimer: number | null = null;
const baseStageCanvas = document.createElement('canvas');

function showExportDone(message: string): void {
  exportDoneMessage.textContent = message;
  exportDoneBanner.hidden = false;
}

function hideExportDone(): void {
  exportDoneBanner.hidden = true;
}

function returnToHome(): void {
  annotOverlay.clearSelection();
  setDrawerOpen(false);
  hideExportDone();
  manager.goHome();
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
    void refreshThumbnail(active.id);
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
  }));
});

async function refreshThumbnail(pageId: string): Promise<void> {
  const target = manager.getSnapshot().pages.find((p) => p.id === pageId);
  if (!target) return;
  try {
    const thumbUrl = await generatePageThumbnail(target);
    manager.updatePage(pageId, () => ({ thumbnailDataUrl: thumbUrl }));
  } catch {
    // Keep existing thumbnail if rendering fails.
  }
}

async function ingestFiles(files: FileList | File[]): Promise<void> {
  const list = Array.from(files);
  if (list.length === 0) return;

  hideExportDone();
  manager.setError(null);
  manager.setLoading(`Memuat ${list.length} gambar secara lokal...`);

  const created: ScanPage[] = [];
  const errors: string[] = [];

  for (const file of list) {
    try {
      const decoded = await decodeImageFile(file);
      const page = buildScanPage(makeId('page'), decoded);
      page.thumbnailDataUrl = await generatePageThumbnail(page);
      created.push(page);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `Gagal memuat ${file.name}`);
    }
  }

  manager.setLoading(null);
  if (created.length > 0) {
    manager.addPages(created);
  }
  if (errors.length > 0) {
    manager.setError(errors.join(' '));
  }
}

// Drawer helpers for mobile (<680px)
function setDrawerOpen(open: boolean): void {
  pageRail.dataset.open = open ? 'true' : 'false';
  drawerBackdrop.hidden = !open;
  btnPagesDrawer.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    btnCloseDrawer.focus();
  } else if (document.activeElement && pageRail.contains(document.activeElement)) {
    btnPagesDrawer.focus();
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

function openFilePicker(): void {
  fileInput.value = '';
  fileInput.click();
}

fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files.length > 0) {
    void ingestFiles(fileInput.files);
  }
});

btnImport.addEventListener('click', openFilePicker);
btnEmptyUpload.addEventListener('click', openFilePicker);
btnAddPage.addEventListener('click', () => {
  setDrawerOpen(false);
  openFilePicker();
});

btnEmptySample.addEventListener('click', async () => {
  manager.setLoading('Menyiapkan dokumen contoh...');
  try {
    const sample = await createSampleDocumentFile();
    await ingestFiles([sample]);
  } catch (err) {
    manager.setLoading(null);
    manager.setError(err instanceof Error ? err.message : 'Gagal membuat dokumen contoh.');
  }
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
    void ingestFiles(dt.files);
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
btnHome.addEventListener('click', returnToHome);
btnExportGoHome.addEventListener('click', returnToHome);
btnDismissExportDone.addEventListener('click', hideExportDone);
btnResumeWorkspace.addEventListener('click', () => {
  hideExportDone();
  manager.openWorkspace();
});
btnNewSession.addEventListener('click', () => {
  hideExportDone();
  manager.resetWorkspace();
});

btnRotateLeft.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.rotatePage(active.id, -90);
  void refreshThumbnail(active.id);
});

btnRotateRight.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.rotatePage(active.id, 90);
  void refreshThumbnail(active.id);
});

btnCompare.addEventListener('click', () => {
  const snap = manager.getSnapshot();
  manager.setCompareOriginal(!snap.compareOriginal);
});

btnAutoDetect.addEventListener('click', async () => {
  const active = manager.getActivePage();
  if (!active) return;
  const ctx = stageCanvas.getContext('2d');
  if (!ctx) return;
  await renderSourcePreview(active, stageCanvas);
  const imgData = ctx.getImageData(0, 0, stageCanvas.width, stageCanvas.height);
  const res = await detectDocumentCornersAccelerated(imgData.data, stageCanvas.width, stageCanvas.height);
  manager.updatePage(active.id, () => ({
    corners: res.corners,
    detectionConfidence: res.confidence,
  }));
});

btnFullFrame.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, () => ({
    corners: createInsetQuad(0),
    detectionConfidence: 'fallback',
  }));
});

btnSplitBook.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.splitPageAsBook(active.id, () => makeId('page'));
  const pages = manager.getSnapshot().pages;
  pages.forEach((p) => {
    void refreshThumbnail(p.id);
  });
});

btnApplyCrop.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (active) {
    void refreshThumbnail(active.id);
  }
  manager.setMode('filter');
});

function syncAdjustment(patch: Partial<{ brightness: number; contrast: number; sharpness: number }>, refreshThumb = false): void {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, (p) => ({
    adjustments: { ...p.adjustments, ...patch },
  }));
  if (refreshThumb) void refreshThumbnail(active.id);
}

sliderBrightness.addEventListener('input', () => {
  valBrightness.textContent = sliderBrightness.value;
  syncAdjustment({ brightness: Number(sliderBrightness.value) });
});
sliderBrightness.addEventListener('change', () => {
  const active = manager.getActivePage();
  if (active) void refreshThumbnail(active.id);
});

sliderContrast.addEventListener('input', () => {
  valContrast.textContent = sliderContrast.value;
  syncAdjustment({ contrast: Number(sliderContrast.value) });
});
sliderContrast.addEventListener('change', () => {
  const active = manager.getActivePage();
  if (active) void refreshThumbnail(active.id);
});

sliderSharpness.addEventListener('input', () => {
  valSharpness.textContent = sliderSharpness.value;
  syncAdjustment({ sharpness: Number(sliderSharpness.value) });
});
sliderSharpness.addEventListener('change', () => {
  const active = manager.getActivePage();
  if (active) void refreshThumbnail(active.id);
});

btnResetFilter.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.updatePage(active.id, () => ({
    preset: 'original',
    adjustments: { ...DEFAULT_ADJUSTMENTS },
  }));
  void refreshThumbnail(active.id);
});

btnApplyAllFilters.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.applyFilterToAll(active.preset);
  manager.getSnapshot().pages.forEach((p) => {
    void refreshThumbnail(p.id);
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
    void refreshThumbnail(active.id);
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
    void refreshThumbnail(active.id);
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
  onTextCommitDone: () => {
    const active = manager.getActivePage();
    if (active) void refreshThumbnail(active.id);
  },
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
      void refreshThumbnail(active.id);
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

sliderAnnotSize.addEventListener('change', () => {
  const selectedTextId = annotOverlay.getSelectedTextId();
  const active = manager.getActivePage();
  if (selectedTextId && active) {
    void refreshThumbnail(active.id);
  }
});

btnAnnotCenter.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  const size = Number(sliderAnnotSize.value);
  if (currentAnnotTool === 'text') {
    const textItem: TextAnnotation = {
      id: makeId('ann'),
      kind: 'text',
      x: 0.32,
      y: 0.44,
      text: '',
      fontSize: Math.max(16, size * 1.4),
      color: currentAnnotColor,
    };
    manager.addAnnotation(active.id, textItem);
    annotOverlay.focusTextById(textItem.id, true);
    return;
  }

  const item: AnnotationItem =
    currentAnnotTool === 'redact'
      ? {
          id: makeId('ann'),
          kind: 'redact',
          x: 0.3,
          y: 0.45,
          width: 0.4,
          height: 0.08,
          color: currentAnnotColor,
        }
      : {
          id: makeId('ann'),
          kind: 'ink',
          points: [
            { x: 0.35, y: 0.56 },
            { x: 0.44, y: 0.48 },
            { x: 0.52, y: 0.54 },
            { x: 0.63, y: 0.46 },
          ],
          strokeWidth: Math.max(3, Math.round(size * 0.45)),
          color: currentAnnotColor,
        };
  manager.addAnnotation(active.id, item);
  annotOverlay.flashCommit(item);
  void refreshThumbnail(active.id);
});

btnUndoAnnot.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.undoAnnotation(active.id);
  void refreshThumbnail(active.id);
});

btnClearAnnot.addEventListener('click', () => {
  const active = manager.getActivePage();
  if (!active) return;
  manager.clearAnnotations(active.id);
  void refreshThumbnail(active.id);
});

function stopCameraStream(): void {
  if (cameraStream) {
    cameraStream.getTracks().forEach((t) => t.stop());
    cameraStream = null;
  }
  cameraVideo.srcObject = null;
}

async function openCameraModal(trigger: HTMLElement): Promise<void> {
  lastDialogTrigger = trigger;
  cameraError.hidden = true;
  cameraError.textContent = '';
  btnCaptureFrame.disabled = true;
  cameraDialog.showModal();

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    cameraError.textContent = 'Kamera browser tidak tersedia di perangkat ini. Gunakan Pilih File Gambar.';
    cameraError.hidden = false;
    return;
  }

  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false,
    });
    cameraVideo.srcObject = cameraStream;
    await cameraVideo.play();
    btnCaptureFrame.disabled = false;
  } catch {
    cameraError.textContent = 'Izin kamera ditolak atau kamera tidak ditemukan. Anda tetap bisa memilih file gambar lokal.';
    cameraError.hidden = false;
  }
}

function closeCameraModal(): void {
  stopCameraStream();
  if (cameraDialog.open) cameraDialog.close();
  lastDialogTrigger?.focus();
}

btnCamera.addEventListener('click', () => void openCameraModal(btnCamera));
btnEmptyCamera.addEventListener('click', () => void openCameraModal(btnEmptyCamera));
btnCloseCamera.addEventListener('click', closeCameraModal);
cameraDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeCameraModal();
});
cameraDialog.addEventListener('click', (e) => {
  if (e.target === cameraDialog) closeCameraModal();
});

btnCameraFallbackFile.addEventListener('click', () => {
  closeCameraModal();
  openFilePicker();
});

btnCaptureFrame.addEventListener('click', async () => {
  if (!cameraStream || cameraVideo.videoWidth === 0) return;
  const c = document.createElement('canvas');
  c.width = cameraVideo.videoWidth;
  c.height = cameraVideo.videoHeight;
  const ctx = c.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(cameraVideo, 0, 0, c.width, c.height);
  const blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, 'image/jpeg', 0.92));
  closeCameraModal();
  if (blob) {
    const file = new File([blob], `kamera-${Date.now()}.jpg`, { type: 'image/jpeg' });
    await ingestFiles([file]);
  }
});

function syncExportDialog(snap: WorkspaceSnapshot, resetFilename = false): void {
  for (const btn of exportFormatButtons) {
    btn.setAttribute('aria-pressed', btn.dataset.exportFormat === selectedExportFormat ? 'true' : 'false');
  }

  const pageCount = snap.pages.length;
  const activeIdx = Math.max(0, snap.pages.findIndex((p) => p.id === snap.activePageId));
  const isPdf = selectedExportFormat === 'pdf';
  const multiImage = !isPdf && pageCount > 1;

  exportScopeGroup.hidden = !multiImage;
  exportScopeSelect.value = selectedExportScope;
  exportPdfOptions.hidden = !isPdf;
  exportQualityGroup.hidden = selectedExportFormat === 'png';

  const stemSource = resetFilename
    ? slugifyFilename(snap.documentTitle)
    : exportFilenameInput.value || slugifyFilename(snap.documentTitle);
  exportFilenameInput.value = swapExportExtension(stemSource, selectedExportFormat, selectedExportScope, pageCount);

  const label = getFormatLabel(selectedExportFormat);
  if (isPdf) {
    exportSummary.textContent = `${pageCount} halaman siap diekspor ke PDF secara lokal`;
    btnConfirmExport.textContent = 'Unduh PDF';
  } else if (multiImage && selectedExportScope === 'zip') {
    exportSummary.textContent = `${pageCount} halaman ke arsip ZIP (${label})`;
    btnConfirmExport.textContent = 'Unduh ZIP';
  } else if (multiImage && selectedExportScope === 'long') {
    exportSummary.textContent = `${pageCount} halaman digabung jadi 1 gambar ${label}`;
    btnConfirmExport.textContent = `Unduh ${label}`;
  } else {
    exportSummary.textContent = `Halaman ${activeIdx + 1} ke ${label} secara lokal`;
    btnConfirmExport.textContent = `Unduh ${label}`;
  }
}

function openExportModal(): void {
  const snap = manager.getSnapshot();
  if (snap.pages.length === 0) return;
  lastDialogTrigger = btnExport;
  syncExportDialog(snap, true);
  exportDialog.showModal();
}

function closeExportModal(): void {
  if (exportDialog.open) exportDialog.close();
  lastDialogTrigger?.focus();
}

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
  selectedExportScope = exportScopeSelect.value as ImageExportScope;
  syncExportDialog(manager.getSnapshot(), false);
});

exportQualitySlider.addEventListener('input', () => {
  exportQualityVal.textContent = `${exportQualitySlider.value}%`;
});
exportWatermarkCheck.addEventListener('change', () => {
  exportWatermarkFields.hidden = !exportWatermarkCheck.checked;
});
exportWatermarkOpacity.addEventListener('input', () => {
  exportWatermarkOpacityVal.textContent = `${exportWatermarkOpacity.value}%`;
});

exportForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const snap = manager.getSnapshot();
  if (snap.pages.length === 0) return;

  const format = selectedExportFormat;
  const scope = selectedExportScope;
  const filename = swapExportExtension(
    exportFilenameInput.value || slugifyFilename(snap.documentTitle),
    format,
    scope,
    snap.pages.length,
  );
  const quality = Number(exportQualitySlider.value) / 100;
  const watermark: WatermarkOptions = {
    watermarkEnabled: exportWatermarkCheck.checked,
    watermarkText: exportWatermarkText.value,
    watermarkOpacity: Number(exportWatermarkOpacity.value) / 100,
    watermarkTiled: exportWatermarkTiled.checked,
  };

  closeExportModal();

  try {
    if (format === 'pdf') {
      manager.setLoading(`Menyusun PDF (${snap.pages.length} halaman)...`);
      const options: PdfExportOptions = {
        ...DEFAULT_PDF_OPTIONS,
        filename,
        pageSize: exportPageSizeSelect.value as PdfExportOptions['pageSize'],
        orientation: exportOrientationSelect.value as PdfExportOptions['orientation'],
        marginPt: Number(exportMarginSelect.value) as PdfExportOptions['marginPt'],
        jpegQuality: quality,
        ...watermark,
      };
      const rendered = [];
      for (const page of snap.pages) {
        rendered.push(await renderPageForPdfExport(page, options));
      }
      const pdfBytes = await exportPagesToPdfAccelerated(rendered, options);
      const pdfBlob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
      await triggerDownload(pdfBlob, options.filename);
      return;
    }

    const label = getFormatLabel(format);
    if (snap.pages.length > 1 && scope === 'zip') {
      manager.setLoading(`Menyiapkan ZIP ${label} (${snap.pages.length} halaman)...`);
      const stem = stripExportExtension(filename);
      const entries = [];
      for (let i = 0; i < snap.pages.length; i++) {
        const rendered = await renderPageToImageBlob(snap.pages[i], format, {
          maxDim: 1800,
          quality,
          watermark,
        });
        entries.push({
          name: buildZipPageFilename(stem, i + 1, snap.pages.length, format),
          data: rendered.bytes,
        });
      }
      const zipBytes = buildStoreZip(entries);
      const zipBlob = new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' });
      await triggerDownload(zipBlob, filename);
      return;
    }

    if (snap.pages.length > 1 && scope === 'long') {
      manager.setLoading(`Menggabung ${snap.pages.length} halaman ke ${label}...`);
      const longBlob = await renderPagesToLongImageBlob(snap.pages, format, {
        quality,
        watermark,
      });
      await triggerDownload(longBlob, filename);
      return;
    }

    const active = snap.pages.find((p) => p.id === snap.activePageId) ?? snap.pages[0];
    manager.setLoading(`Menyiapkan file ${label}...`);
    const single = await renderPageToImageBlob(active, format, {
      maxDim: 1800,
      quality,
      watermark,
    });
    const outBlob = single.blob.type ? single.blob : new Blob([single.blob], { type: getFormatMime(format) });
    await triggerDownload(outBlob, filename);
  } catch (err) {
    manager.setError(err instanceof Error ? err.message : 'Gagal mengekspor dokumen.');
  } finally {
    manager.setLoading(null);
  }
});

function renderPageList(snap: WorkspaceSnapshot): void {
  pageList.innerHTML = '';
  snap.pages.forEach((page, index) => {
    const li = document.createElement('li');
    li.className = 'page-card';
    li.dataset.active = page.id === snap.activePageId ? 'true' : 'false';

    const selectBtn = document.createElement('button');
    selectBtn.type = 'button';
    selectBtn.className = 'page-select-btn';
    selectBtn.setAttribute('aria-label', `Pilih halaman ${index + 1}`);

    const img = document.createElement('img');
    img.className = 'page-thumb';
    img.width = 140;
    img.height = 186;
    img.alt = `Pratinjau halaman ${index + 1}`;
    img.src = page.thumbnailDataUrl || page.sourceDataUrl;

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
    btnUp.title = 'Naik';
    btnUp.setAttribute('aria-label', `Pindah halaman ${index + 1} naik`);
    btnUp.addEventListener('click', () => manager.movePage(page.id, -1));

    const btnDown = document.createElement('button');
    btnDown.type = 'button';
    btnDown.className = 'btn btn-small btn-secondary';
    btnDown.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M10 5v10M5.5 10.5 10 15l4.5-4.5"/></svg>';
    btnDown.disabled = index === snap.pages.length - 1;
    btnDown.title = 'Turun';
    btnDown.setAttribute('aria-label', `Pindah halaman ${index + 1} turun`);
    btnDown.addEventListener('click', () => manager.movePage(page.id, 1));

    const btnDup = document.createElement('button');
    btnDup.type = 'button';
    btnDup.className = 'btn btn-small btn-secondary';
    btnDup.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><rect x="7" y="7" width="9" height="9"/><path d="M13 7V4H4v9h3"/></svg>';
    btnDup.title = 'Duplikat';
    btnDup.setAttribute('aria-label', `Duplikat halaman ${index + 1}`);
    btnDup.addEventListener('click', () => manager.duplicatePage(page.id, () => makeId('page')));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-small btn-danger-outline';
    btnDel.innerHTML =
      '<svg class="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M5.5 5.5 14.5 14.5M14.5 5.5 5.5 14.5"/></svg>';
    btnDel.title = 'Hapus';
    btnDel.setAttribute('aria-label', `Hapus halaman ${index + 1}`);
    btnDel.addEventListener('click', () => manager.deletePage(page.id));

    actions.append(btnUp, btnDown, btnDup, btnDel);
    li.append(selectBtn, actions);
    pageList.appendChild(li);
  });
}

function renderAnnotationList(page: ScanPage): void {
  annotList.innerHTML = '';
  btnUndoAnnot.disabled = page.annotations.length === 0;
  btnClearAnnot.disabled = page.annotations.length === 0;

  page.annotations.forEach((ann, idx) => {
    const li = document.createElement('li');
    li.className = 'annot-item';
    const firstLine = ann.kind === 'text' ? ann.text.trim().split('\n')[0] : '';
    const label =
      ann.kind === 'redact'
        ? `Redaksi #${idx + 1}`
        : ann.kind === 'ink'
          ? `Tinta #${idx + 1}`
          : firstLine
            ? `"${firstLine}"`
            : 'Teks baru';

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
    delBtn.textContent = 'Hapus';
    delBtn.setAttribute('aria-label', `Hapus ${label}`);
    delBtn.addEventListener('click', () => {
      manager.removeAnnotation(page.id, ann.id);
      void refreshThumbnail(page.id);
    });

    li.appendChild(delBtn);
    annotList.appendChild(li);
  });
}

async function renderActiveStage(snap: WorkspaceSnapshot): Promise<void> {
  const active = snap.pages.find((p) => p.id === snap.activePageId) ?? null;
  if (!active || snap.view === 'home') {
    lastStageKey = '';
    lastBaseStageKey = '';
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
    cropOverlay.update(active.corners, stageCanvas, false);
  }

  const seq = ++renderSeq;
  if (snap.mode === 'crop') {
    annotOverlay.setVisible(false);
    lastBaseStageKey = '';
    baseStageCanvas.width = 0;
    baseStageCanvas.height = 0;
    await renderSourcePreview(active, stageCanvas);
    if (seq !== renderSeq) return;
    cropOverlay.update(active.corners, stageCanvas, true);
  } else {
    const baseKey = JSON.stringify({
      id: active.id,
      cmp: snap.compareOriginal,
      rot: active.rotation,
      pre: active.preset,
      adj: active.adjustments,
      crn: active.corners,
    });
    if (baseKey !== lastBaseStageKey || baseStageCanvas.width === 0) {
      await renderProcessedPage(active, baseStageCanvas, {
        maxDim: 1200,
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
    const textItems = active.annotations.filter((a): a is TextAnnotation => a.kind === 'text');
    annotOverlay.syncTextItems(isAnnotate ? textItems : []);
    annotOverlay.setVisible(isAnnotate);
  }
}

manager.subscribe((snap) => {
  if (docTitleInput.value !== snap.documentTitle) {
    docTitleInput.value = snap.documentTitle;
  }
  const isDark = snap.theme === 'dark';
  btnTheme.setAttribute('aria-pressed', isDark ? 'true' : 'false');
  btnTheme.setAttribute('aria-label', isDark ? 'Aktifkan mode terang' : 'Aktifkan mode gelap');
  themeIcon.innerHTML = isDark
    ? '<circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4"/>'
    : '<path d="M14.8 12.6A5.8 5.8 0 0 1 7.4 5.2a6 6 0 1 0 7.4 7.4z"/>';

  const hasPages = snap.pages.length > 0;
  const inWorkspace = hasPages && snap.view === 'workspace';
  docTitleField.hidden = !inWorkspace;
  btnHome.hidden = !inWorkspace;
  btnExport.disabled = !hasPages;
  btnPagesDrawer.textContent = `Hal. (${snap.pages.length})`;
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
  workspaceShell.hidden = !inWorkspace;
  homeResumeBar.hidden = inWorkspace || !hasPages;
  if (!inWorkspace && hasPages) {
    resumeDocTitle.textContent = snap.documentTitle;
    resumePageCount.textContent = `${snap.pages.length} halaman tersimpan`;
  }

  if (!inWorkspace) {
    setDrawerOpen(false);
    void renderActiveStage(snap);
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
      cropStatus.dataset.detected = active.detectionConfidence === 'detected' ? 'true' : 'false';
      cropStatusText.textContent =
        active.detectionConfidence === 'detected'
          ? `Tepi otomatis (${active.sourceWidth}x${active.sourceHeight})`
          : `Manual (${active.sourceWidth}x${active.sourceHeight})`;

      for (const [presetId, btn] of filterButtons.entries()) {
        btn.setAttribute('aria-pressed', active.preset === presetId ? 'true' : 'false');
      }
      if (snap.mode === 'filter') {
        void refreshFilterPreviews(active);
      }
      sliderBrightness.value = String(active.adjustments.brightness);
      valBrightness.textContent = String(active.adjustments.brightness);
      sliderContrast.value = String(active.adjustments.contrast);
      valContrast.textContent = String(active.adjustments.contrast);
      sliderSharpness.value = String(active.adjustments.sharpness);
      valSharpness.textContent = String(active.adjustments.sharpness);

      renderAnnotationList(active);
    }
    void renderActiveStage(snap);
  }

  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    void saveWorkspace({
      documentTitle: snap.documentTitle,
      pages: snap.pages,
      activePageId: snap.activePageId,
    });
  }, 400);
});

syncAnnotControls();
appVersionLabel.textContent = `v${APP_VERSION}`;

let availableUpdateVersion = '';

async function runUpdateCheck(manual: boolean): Promise<void> {
  if (manual) {
    btnCheckUpdate.disabled = true;
    updateCheckLabel.textContent = 'Memeriksa...';
  }
  try {
    const res = await checkForAppUpdate();
    if (res.status === 'update-available') {
      availableUpdateVersion = res.release.version;
      updateCheckLabel.textContent = 'Ada update';
      if (!manual && getDismissedUpdateVersion() === res.release.version) {
        return;
      }
      updateMessage.textContent = `Versi baru ${res.release.tagName} tersedia (terpasang v${res.currentVersion}).`;
      btnDownloadUpdate.href = res.release.apkUrl;
      updateBanner.hidden = false;
    } else if (res.status === 'up-to-date') {
      if (manual) {
        updateBanner.hidden = true;
      }
      updateCheckLabel.textContent = 'Sudah terbaru';
    } else if (res.status === 'offline') {
      if (manual) {
        updateCheckLabel.textContent = 'Sedang offline';
      }
    } else if (manual) {
      updateCheckLabel.textContent = 'Gagal cek';
    }
  } finally {
    if (manual) {
      btnCheckUpdate.disabled = false;
    }
  }
}

btnCheckUpdate.addEventListener('click', () => {
  void runUpdateCheck(true);
});

btnDismissUpdate.addEventListener('click', () => {
  if (availableUpdateVersion) {
    setDismissedUpdateVersion(availableUpdateVersion);
  }
  updateBanner.hidden = true;
});

btnDownloadUpdate.addEventListener('click', (e) => {
  if (!isTauriRuntime()) return;
  e.preventDefault();
  void openExternalUrlNative(btnDownloadUpdate.href).catch(() => {
    manager.setError('Gagal membuka tautan pembaruan APK.');
  });
});

void initRustEngine().then((kind) => {
  document.documentElement.dataset.engine = kind;
  engineStatus.dataset.ready = 'true';
  engineStatusText.textContent =
    kind === 'rust-native' ? 'Rust Native' : kind === 'rust-wasm' ? 'Rust WASM' : 'Lokal';
});

if (
  typeof window !== 'undefined' &&
  !isTauriRuntime() &&
  'serviceWorker' in navigator &&
  window.location.protocol.startsWith('http')
) {
  window.addEventListener('load', () => {
    const base = import.meta.env.BASE_URL || './';
    const swUrl = `${base.endsWith('/') ? base : `${base}/`}sw.js`;
    void navigator.serviceWorker.register(swUrl).catch(() => {
      // Offline cache registration is optional; scanning works regardless.
    });
  });
}

void loadSavedWorkspace().then((saved) => {
  if (saved && saved.pages.length > 0 && manager.getSnapshot().pages.length === 0) {
    manager.setDocumentTitle(saved.documentTitle);
    manager.addPages(saved.pages);
    if (saved.activePageId) manager.selectPage(saved.activePageId);
  }
});

if (shouldAutoCheckUpdates()) {
  window.setTimeout(() => {
    void runUpdateCheck(false);
  }, 1200);
}
