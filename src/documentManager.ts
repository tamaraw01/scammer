import { splitBookSpreadQuads } from './geometry';
import {
  DEFAULT_ADJUSTMENTS,
  type AnnotationItem,
  type AppTheme,
  type FilterPreset,
  type Quad,
  type Rotation,
  type ScanPage,
  type WorkspaceMode,
} from './types';

export interface WorkspaceSnapshot {
  documentId: string | null;
  documentTitle: string;
  pages: ScanPage[];
  activePageId: string | null;
  view: 'home' | 'workspace';
  mode: WorkspaceMode;
  compareOriginal: boolean;
  loadingLabel: string | null;
  errorMessage: string | null;
  theme: AppTheme;
}

type Listener = (snapshot: WorkspaceSnapshot) => void;

export class DocumentManager {
  private state: WorkspaceSnapshot;
  private listeners = new Set<Listener>();

  constructor(initial?: Partial<WorkspaceSnapshot>) {
    const pages = initial?.pages ? initial.pages.map((p) => this.clonePage(p)) : [];
    const activePageId =
      initial?.activePageId && pages.some((p) => p.id === initial.activePageId)
        ? initial.activePageId
        : (pages[0]?.id ?? null);

    this.state = {
      documentId: initial?.documentId ?? null,
      documentTitle: initial?.documentTitle || 'Scanned Document',
      pages,
      activePageId,
      view: initial?.view ?? (pages.length > 0 ? 'workspace' : 'home'),
      mode: initial?.mode ?? 'crop',
      compareOriginal: initial?.compareOriginal ?? false,
      loadingLabel: initial?.loadingLabel ?? null,
      errorMessage: initial?.errorMessage ?? null,
      theme: initial?.theme ?? 'light',
    };
  }

  private clonePage(page: ScanPage): ScanPage {
    return {
      ...page,
      corners: page.corners.map((p) => ({ ...p })) as Quad,
      adjustments: { ...page.adjustments },
      annotations: page.annotations.map((a) =>
        a.kind === 'ink' ? { ...a, points: a.points.map((pt) => ({ ...pt })) } : { ...a },
      ),
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): WorkspaceSnapshot {
    return {
      ...this.state,
      pages: this.state.pages.map((p) => this.clonePage(p)),
    };
  }

  getActivePage(): ScanPage | null {
    if (!this.state.activePageId) return null;
    const found = this.state.pages.find((p) => p.id === this.state.activePageId);
    return found ? this.clonePage(found) : null;
  }

  private emit() {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  setDocumentTitle(title: string) {
    this.state.documentTitle = title.trim() || 'Scanned Document';
    this.emit();
  }

  setTheme(theme: AppTheme) {
    this.state.theme = theme;
    this.emit();
  }

  goHome() {
    this.state.view = 'home';
    this.state.compareOriginal = false;
    this.emit();
  }

  openWorkspace() {
    if (this.state.pages.length === 0) return;
    this.state.view = 'workspace';
    this.emit();
  }

  startNewDocument(documentId: string, newPages: ScanPage[], title?: string) {
    const cloned = newPages.map((p) => this.clonePage(p));
    this.state.documentId = documentId;
    this.state.documentTitle = title?.trim() || 'Scanned Document';
    this.state.pages = cloned;
    this.state.activePageId = cloned[cloned.length - 1]?.id ?? null;
    this.state.view = cloned.length > 0 ? 'workspace' : 'home';
    this.state.mode = 'crop';
    this.state.compareOriginal = false;
    this.state.errorMessage = null;
    this.emit();
  }

  openDocument(doc: {
    id: string;
    title: string;
    pages: ScanPage[];
    activePageId?: string | null;
  }) {
    const cloned = doc.pages.map((p) => this.clonePage(p));
    if (cloned.length === 0) return;
    const activePageId =
      doc.activePageId && cloned.some((p) => p.id === doc.activePageId)
        ? doc.activePageId
        : cloned[0].id;
    this.state.documentId = doc.id;
    this.state.documentTitle = doc.title.trim() || 'Scanned Document';
    this.state.pages = cloned;
    this.state.activePageId = activePageId;
    this.state.view = 'workspace';
    this.state.mode = 'crop';
    this.state.compareOriginal = false;
    this.state.errorMessage = null;
    this.emit();
  }

  setMode(mode: WorkspaceMode) {
    this.state.mode = mode;
    if (mode === 'crop') {
      this.state.compareOriginal = false;
    }
    this.emit();
  }

  setCompareOriginal(compare: boolean) {
    this.state.compareOriginal = compare;
    this.emit();
  }

  setLoading(label: string | null) {
    this.state.loadingLabel = label;
    this.emit();
  }

  setError(message: string | null) {
    this.state.errorMessage = message;
    this.emit();
  }

  selectPage(pageId: string) {
    if (this.state.pages.some((p) => p.id === pageId)) {
      this.state.activePageId = pageId;
      this.emit();
    }
  }

  addPages(newPages: ScanPage[]) {
    if (newPages.length === 0) return;
    const cloned = newPages.map((p) => this.clonePage(p));
    this.state.pages = [...this.state.pages, ...cloned];
    this.state.activePageId = cloned[cloned.length - 1].id;
    this.state.view = 'workspace';
    this.state.errorMessage = null;
    this.emit();
  }

  updatePage(pageId: string, updater: (page: ScanPage) => Partial<ScanPage>) {
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    const current = this.clonePage(this.state.pages[idx]);
    const patch = updater(current);
    this.state.pages[idx] = this.clonePage({ ...current, ...patch });
    this.emit();
  }

  deletePage(pageId: string) {
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    this.state.pages = this.state.pages.filter((p) => p.id !== pageId);
    if (this.state.activePageId === pageId) {
      const next = this.state.pages[idx] ?? this.state.pages[idx - 1] ?? null;
      this.state.activePageId = next ? next.id : null;
    }
    if (this.state.pages.length === 0) {
      this.state.view = 'home';
    }
    this.emit();
  }

  duplicatePage(pageId: string, createId: () => string): string | null {
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return null;
    const source = this.state.pages[idx];
    const copyId = createId();
    const copy = this.clonePage({
      ...source,
      id: copyId,
      name: `${source.name} (Copy)`,
    });
    const nextPages = [...this.state.pages];
    nextPages.splice(idx + 1, 0, copy);
    this.state.pages = nextPages;
    this.state.activePageId = copyId;
    this.emit();
    return copyId;
  }

  movePage(pageId: string, direction: -1 | 1) {
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    const targetIdx = idx + direction;
    if (targetIdx < 0 || targetIdx >= this.state.pages.length) return;
    const nextPages = [...this.state.pages];
    [nextPages[idx], nextPages[targetIdx]] = [nextPages[targetIdx], nextPages[idx]];
    this.state.pages = nextPages;
    this.emit();
  }

  rotatePage(pageId: string, delta: 90 | -90) {
    this.updatePage(pageId, (page) => {
      const next = (((page.rotation + delta) % 360) + 360) % 360;
      return { rotation: next as Rotation };
    });
  }

  applyFilterToAll(preset: FilterPreset) {
    const active = this.getActivePage();
    const adj = active ? { ...active.adjustments } : { ...DEFAULT_ADJUSTMENTS };
    this.state.pages = this.state.pages.map((p) =>
      this.clonePage({ ...p, preset, adjustments: { ...adj } }),
    );
    this.emit();
  }

  splitPageAsBook(pageId: string, createId: () => string) {
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx === -1) return;
    const source = this.state.pages[idx];
    const [leftQuad, rightQuad] = splitBookSpreadQuads(source.corners);

    const leftPage = this.clonePage({
      ...source,
      name: `${source.name} (Left)`,
      corners: leftQuad,
    });
    const rightId = createId();
    const rightPage = this.clonePage({
      ...source,
      id: rightId,
      name: `${source.name} (Right)`,
      corners: rightQuad,
      annotations: [],
    });

    const nextPages = [...this.state.pages];
    nextPages.splice(idx, 1, leftPage, rightPage);
    this.state.pages = nextPages;
    this.state.activePageId = leftPage.id;
    this.emit();
  }

  addAnnotation(pageId: string, item: AnnotationItem) {
    this.updatePage(pageId, (page) => ({
      annotations: [...page.annotations, item],
    }));
  }

  updateAnnotation(
    pageId: string,
    annotationId: string,
    updater: (item: AnnotationItem) => AnnotationItem,
  ) {
    this.updatePage(pageId, (page) => ({
      annotations: page.annotations.map((a) => (a.id === annotationId ? updater(a) : a)),
    }));
  }

  undoAnnotation(pageId: string) {
    this.updatePage(pageId, (page) => ({
      annotations: page.annotations.slice(0, -1),
    }));
  }

  removeAnnotation(pageId: string, annotationId: string) {
    this.updatePage(pageId, (page) => ({
      annotations: page.annotations.filter((a) => a.id !== annotationId),
    }));
  }

  clearAnnotations(pageId: string) {
    this.updatePage(pageId, () => ({ annotations: [] }));
  }

  resetWorkspace() {
    this.state.documentId = null;
    this.state.documentTitle = 'Scanned Document';
    this.state.pages = [];
    this.state.activePageId = null;
    this.state.view = 'home';
    this.state.mode = 'crop';
    this.state.compareOriginal = false;
    this.state.errorMessage = null;
    this.emit();
  }
}
