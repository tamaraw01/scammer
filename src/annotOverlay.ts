import { clamp01 } from './geometry';
import type { AnnotationItem, AnnotationTool, Point, TextAnnotation } from './types';

export interface AnnotToolState {
  tool: AnnotationTool;
  color: string;
  size: number;
  active: boolean;
}

export interface AnnotOverlayOptions {
  getToolState: () => AnnotToolState;
  onCommit: (item: AnnotationItem) => void;
  onCreateText: (item: TextAnnotation) => void;
  onUpdateText: (
    id: string,
    patch: Partial<Pick<TextAnnotation, 'x' | 'y' | 'text' | 'color' | 'fontSize'>>,
  ) => void;
  onDeleteText: (id: string) => void;
  onSelectText: (item: TextAnnotation | null) => void;
  onTextCommitDone: (item: TextAnnotation) => void;
  createId: () => string;
}

export interface AnnotOverlayController {
  setVisible: (visible: boolean) => void;
  syncTool: () => void;
  syncTextItems: (items: ReadonlyArray<TextAnnotation>) => void;
  focusTextById: (id: string, startEditing?: boolean) => void;
  getSelectedTextId: () => string | null;
  clearSelection: () => void;
  flashCommit: (item: AnnotationItem) => void;
  destroy: () => void;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function drawCornerBrackets(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  arm: number,
): void {
  const len = Math.min(arm, w * 0.4, h * 0.4);
  if (len <= 1) return;
  ctx.beginPath();
  ctx.moveTo(x, y + len);
  ctx.lineTo(x, y);
  ctx.lineTo(x + len, y);
  ctx.moveTo(x + w - len, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + len);
  ctx.moveTo(x + w, y + h - len);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w - len, y + h);
  ctx.moveTo(x + len, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + h - len);
  ctx.stroke();
}

export function createAnnotOverlay(
  layerEl: HTMLElement,
  options: AnnotOverlayOptions,
): AnnotOverlayController {
  const canvas = document.createElement('canvas');
  canvas.id = 'annot-live-canvas';
  canvas.className = 'annot-live-canvas';
  canvas.setAttribute('aria-hidden', 'true');

  const textLayer = document.createElement('div');
  textLayer.id = 'annot-text-layer';
  textLayer.className = 'annot-text-layer';

  layerEl.append(canvas, textLayer);

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');

  let visible = false;
  let dragging = false;
  let activePointerId: number | null = null;
  let dragStartPt: Point | null = null;
  let currentPt: Point | null = null;
  let hoverPt: Point | null = null;
  let hoverPointerType = 'mouse';
  let liveInkPoints: Point[] = [];
  let rafId: number | null = null;
  let dashPhase = 0;
  let lastFrameMs = 0;

  let latestTextItems: TextAnnotation[] = [];
  let selectedTextId: string | null = null;
  let editingTextId: string | null = null;
  const textBoxes = new Map<string, HTMLDivElement>();

  const clampBoxCoords = (x: number, y: number): { x: number; y: number } => ({
    x: Math.max(0.01, Math.min(0.9, x)),
    y: Math.max(0.01, Math.min(0.92, y)),
  });

  const stopLoop = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastFrameMs = 0;
  };

  const toNormalized = (e: PointerEvent): Point => {
    const rect = layerEl.getBoundingClientRect();
    return {
      x: clamp01((e.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((e.clientY - rect.top) / Math.max(1, rect.height)),
    };
  };

  const clearCanvas = () => {
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    layerEl.dataset.drawing = 'false';
    layerEl.dataset.previewActive = 'false';
  };

  const computeFontMetrics = (
    fontSize: number,
    layerRect?: DOMRect,
  ): { fontPx: number; lineHeight: number } => {
    const rect = layerRect ?? layerEl.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    const baseScale = Math.max(w, h) / 1000;
    const fontPx = Math.max(12, Math.round(fontSize * baseScale));
    const lineHeight = Math.round(fontPx * 1.25);
    return { fontPx, lineHeight };
  };

  const sizeTextBox = (
    box: HTMLDivElement,
    item: TextAnnotation,
    currentText: string,
    layerRect?: DOMRect,
  ): void => {
    const rect = layerRect ?? layerEl.getBoundingClientRect();
    const layerW = Math.max(120, rect.width);
    const { fontPx, lineHeight } = computeFontMetrics(item.fontSize, rect);

    const displayEl = box.querySelector<HTMLDivElement>('.annot-text-display');
    const inputEl = box.querySelector<HTMLTextAreaElement>('.annot-text-input');
    const lines = (currentText || 'Type text...').replace(/\r\n/g, '\n').split('\n');

    let maxLineW = 72;
    if (measureCtx) {
      measureCtx.font = `600 ${fontPx}px sans-serif`;
      for (const line of lines) {
        const w = measureCtx.measureText(line).width;
        if (w > maxLineW) maxLineW = w;
      }
    } else {
      maxLineW = Math.max(...lines.map((l) => l.length * fontPx * 0.62), 72);
    }

    const leftPx = item.x * layerW;
    const maxAvailW = Math.max(96, layerW - leftPx - 8);
    const desiredW = Math.min(maxAvailW, Math.max(96, Math.ceil(maxLineW) + 28));
    let desiredH = Math.max(lineHeight + 12, lines.length * lineHeight + 12);

    box.style.left = `${(item.x * 100).toFixed(2)}%`;
    box.style.top = `${(item.y * 100).toFixed(2)}%`;
    box.dataset.flipBar = item.y < 0.14 ? 'true' : 'false';

    if (displayEl) {
      displayEl.style.fontSize = `${fontPx}px`;
      displayEl.style.lineHeight = `${lineHeight}px`;
      displayEl.style.color = item.color;
      displayEl.style.maxWidth = `${maxAvailW}px`;
    }

    if (inputEl) {
      inputEl.style.fontSize = `${fontPx}px`;
      inputEl.style.lineHeight = `${lineHeight}px`;
      inputEl.style.color = item.color;
      inputEl.style.width = `${desiredW}px`;
      inputEl.style.maxWidth = `${maxAvailW}px`;
      inputEl.style.height = 'auto';
      if (!inputEl.hidden && inputEl.scrollHeight > desiredH) {
        desiredH = inputEl.scrollHeight + 4;
      }
      inputEl.style.height = `${desiredH}px`;
    }
  };

  const computeFxRect = (item: AnnotationItem): { x: number; y: number; width: number; height: number } => {
    if (item.kind === 'redact') {
      return {
        x: clamp01(item.x),
        y: clamp01(item.y),
        width: Math.max(0.03, Math.min(1 - item.x, item.width)),
        height: Math.max(0.03, Math.min(1 - item.y, item.height)),
      };
    }
    if (item.kind === 'ink' && item.points.length > 0) {
      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const p of item.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const x = clamp01(minX - 0.015);
      const y = clamp01(minY - 0.015);
      return {
        x,
        y,
        width: Math.max(0.06, Math.min(1 - x, maxX - minX + 0.03)),
        height: Math.max(0.05, Math.min(1 - y, maxY - minY + 0.03)),
      };
    }
    const textLines = item.kind === 'text' ? item.text.split('\n') : ['TEXT'];
    const longest = Math.max(...textLines.map((l) => l.length), 4);
    const estW = Math.min(0.5, Math.max(0.14, longest * 0.02));
    const estH = Math.min(0.4, Math.max(0.055, textLines.length * 0.045));
    const x = clamp01(item.kind === 'text' ? item.x : 0.4);
    const y = clamp01(item.kind === 'text' ? item.y : 0.45);
    return {
      x,
      y,
      width: Math.min(1 - x, estW),
      height: Math.min(1 - y, estH),
    };
  };

  const flashCommit = (item: AnnotationItem) => {
    if (!visible) return;
    const box = computeFxRect(item);
    const fx = document.createElement('span');
    fx.className = 'annot-commit-fx';
    fx.dataset.kind = item.kind;
    fx.style.left = `${(box.x * 100).toFixed(2)}%`;
    fx.style.top = `${(box.y * 100).toFixed(2)}%`;
    fx.style.width = `${(box.width * 100).toFixed(2)}%`;
    fx.style.height = `${(box.height * 100).toFixed(2)}%`;
    fx.style.setProperty('--fx-color', item.color);
    fx.setAttribute('aria-hidden', 'true');
    layerEl.appendChild(fx);

    const cleanup = () => fx.remove();
    fx.addEventListener('animationend', cleanup, { once: true });
    window.setTimeout(cleanup, 340);
  };

  const finishEditing = (deselectToo = false) => {
    const activeEditId = editingTextId;
    if (!activeEditId) {
      if (deselectToo && selectedTextId) {
        selectedTextId = null;
        options.onSelectText(null);
        refreshTextBoxStates();
      }
      return;
    }

    editingTextId = null;
    const box = textBoxes.get(activeEditId);
    const ta = box?.querySelector<HTMLTextAreaElement>('.annot-text-input');
    const item = latestTextItems.find((t) => t.id === activeEditId) ?? null;
    const value = ta ? ta.value : (item?.text ?? '');

    if (!value.trim()) {
      selectedTextId = null;
      options.onSelectText(null);
      latestTextItems = latestTextItems.filter((t) => t.id !== activeEditId);
      box?.remove();
      textBoxes.delete(activeEditId);
      options.onDeleteText(activeEditId);
      return;
    }

    if (item) {
      const updated = { ...item, text: value };
      options.onUpdateText(activeEditId, { text: value });
      options.onTextCommitDone(updated);
      flashCommit(updated);
    }

    if (deselectToo) {
      selectedTextId = null;
      options.onSelectText(null);
    }
    refreshTextBoxStates();
  };

  const createTextBoxElement = (item: TextAnnotation): HTMLDivElement => {
    const box = document.createElement('div');
    box.className = 'annot-text-box';
    box.dataset.annotId = item.id;
    box.dataset.selected = 'false';
    box.dataset.editing = 'false';
    box.dataset.dragging = 'false';

    const bar = document.createElement('div');
    bar.className = 'annot-text-bar';

    const handleBtn = document.createElement('button');
    handleBtn.type = 'button';
    handleBtn.className = 'annot-text-handle';
    handleBtn.setAttribute('aria-label', 'Drag text position');
    handleBtn.title = 'Move';
    handleBtn.innerHTML =
      '<svg class="annot-mini-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M8 2v12M2 8h12M6 4 8 2l2 2M6 12l2 2 2-2M4 6 2 8l2 2M12 6l2 2-2 2"/></svg>';

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'annot-text-done';
    doneBtn.setAttribute('aria-label', 'Finish editing text');
    doneBtn.title = 'Done';
    doneBtn.textContent = '✓';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'annot-text-del';
    delBtn.setAttribute('aria-label', 'Delete text');
    delBtn.title = 'Delete';
    delBtn.textContent = '×';

    bar.append(handleBtn, doneBtn, delBtn);

    const display = document.createElement('div');
    display.className = 'annot-text-display';
    display.tabIndex = 0;
    display.setAttribute('role', 'button');
    display.setAttribute('aria-label', 'Tap to edit or drag text');

    const ta = document.createElement('textarea');
    ta.className = 'annot-text-input';
    ta.rows = 1;
    ta.placeholder = 'Type text...';
    ta.setAttribute('aria-label', 'Annotation text content');

    box.append(bar, display, ta);

    box.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });

    const getCurrentItem = () => latestTextItems.find((t) => t.id === item.id) ?? item;

    const attachDrag = (
      targetEl: HTMLElement,
      editOnTap: boolean,
    ) => {
      let dragState: {
        pointerId: number;
        startClientX: number;
        startClientY: number;
        origX: number;
        origY: number;
        moved: boolean;
      } | null = null;

      targetEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        e.preventDefault();
        e.stopPropagation();
        const cur = getCurrentItem();
        if (editingTextId && editingTextId !== cur.id) {
          finishEditing(false);
        }
        selectedTextId = cur.id;
        options.onSelectText(cur);
        refreshTextBoxStates();

        dragState = {
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          origX: cur.x,
          origY: cur.y,
          moved: false,
        };
        if (typeof targetEl.setPointerCapture === 'function') {
          try {
            targetEl.setPointerCapture(e.pointerId);
          } catch {
            // Ignore synthetic mouse events.
          }
        }
      });

      targetEl.addEventListener('pointermove', (e) => {
        if (!dragState) return;
        const dxPx = e.clientX - dragState.startClientX;
        const dyPx = e.clientY - dragState.startClientY;
        if (!dragState.moved && Math.hypot(dxPx, dyPx) < 4) return;
        dragState.moved = true;
        box.dataset.dragging = 'true';

        const rect = layerEl.getBoundingClientRect();
        const next = clampBoxCoords(
          dragState.origX + dxPx / Math.max(1, rect.width),
          dragState.origY + dyPx / Math.max(1, rect.height),
        );
        box.style.left = `${(next.x * 100).toFixed(2)}%`;
        box.style.top = `${(next.y * 100).toFixed(2)}%`;
        box.dataset.flipBar = next.y < 0.14 ? 'true' : 'false';
      });

      const finishBoxDrag = (e: PointerEvent) => {
        if (!dragState) return;
        const st = dragState;
        dragState = null;
        box.dataset.dragging = 'false';

        if (typeof targetEl.releasePointerCapture === 'function') {
          try {
            if (targetEl.hasPointerCapture?.(st.pointerId)) {
              targetEl.releasePointerCapture(st.pointerId);
            }
          } catch {
            // Ignore capture release errors.
          }
        }

        const cur = getCurrentItem();
        if (st.moved) {
          const rect = layerEl.getBoundingClientRect();
          const next = clampBoxCoords(
            st.origX + (e.clientX - st.startClientX) / Math.max(1, rect.width),
            st.origY + (e.clientY - st.startClientY) / Math.max(1, rect.height),
          );
          const updated = { ...cur, x: next.x, y: next.y };
          latestTextItems = latestTextItems.map((t) => (t.id === cur.id ? updated : t));
          options.onUpdateText(cur.id, next);
          if (cur.text.trim()) {
            options.onTextCommitDone(updated);
          }
        } else if (editOnTap) {
          enterEditMode(cur.id);
        }
      };

      targetEl.addEventListener('pointerup', finishBoxDrag);
      targetEl.addEventListener('pointercancel', finishBoxDrag);
    };

    attachDrag(handleBtn, false);
    attachDrag(display, true);

    display.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        enterEditMode(item.id);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        deleteBox(item.id);
      }
    });

    doneBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      finishEditing(true);
    });

    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteBox(item.id);
    });

    ta.addEventListener('input', () => {
      const cur = getCurrentItem();
      const updated = { ...cur, text: ta.value };
      latestTextItems = latestTextItems.map((t) => (t.id === cur.id ? updated : t));
      display.textContent = ta.value;
      sizeTextBox(box, updated, ta.value);
      options.onUpdateText(cur.id, { text: ta.value });
    });

    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        e.stopPropagation();
        finishEditing(true);
      }
    });

    return box;
  };

  const deleteBox = (id: string) => {
    if (editingTextId === id) editingTextId = null;
    if (selectedTextId === id) {
      selectedTextId = null;
      options.onSelectText(null);
    }
    latestTextItems = latestTextItems.filter((t) => t.id !== id);
    const box = textBoxes.get(id);
    box?.remove();
    textBoxes.delete(id);
    options.onDeleteText(id);
  };

  const refreshTextBoxStates = () => {
    const layerRect = layerEl.getBoundingClientRect();
    for (const item of latestTextItems) {
      const box = textBoxes.get(item.id);
      if (!box) continue;
      const isEditing = editingTextId === item.id;
      const isSelected = selectedTextId === item.id || isEditing;
      box.dataset.editing = isEditing ? 'true' : 'false';
      box.dataset.selected = isSelected ? 'true' : 'false';

      const display = box.querySelector<HTMLDivElement>('.annot-text-display');
      const ta = box.querySelector<HTMLTextAreaElement>('.annot-text-input');
      const doneBtn = box.querySelector<HTMLButtonElement>('.annot-text-done');
      if (display) display.hidden = isEditing;
      if (ta) ta.hidden = !isEditing;
      if (doneBtn) doneBtn.hidden = !isEditing;

      sizeTextBox(box, item, ta && isEditing ? ta.value : item.text, layerRect);
    }
  };

  const enterEditMode = (id: string) => {
    if (editingTextId && editingTextId !== id) {
      finishEditing(false);
    }
    const item = latestTextItems.find((t) => t.id === id);
    const box = textBoxes.get(id);
    if (!item || !box) return;

    selectedTextId = id;
    editingTextId = id;
    options.onSelectText(item);
    refreshTextBoxStates();

    const ta = box.querySelector<HTMLTextAreaElement>('.annot-text-input');
    if (ta) {
      if (ta.value !== item.text) ta.value = item.text;
      ta.focus({ preventScroll: true });
      const endPos = ta.value.length;
      ta.setSelectionRange(endPos, endPos);
      sizeTextBox(box, item, ta.value);
    }
  };

  const syncTextItems = (items: ReadonlyArray<TextAnnotation>) => {
    latestTextItems = items.map((t) => ({ ...t }));
    const incomingIds = new Set(latestTextItems.map((t) => t.id));

    for (const [id, box] of textBoxes.entries()) {
      if (!incomingIds.has(id)) {
        box.remove();
        textBoxes.delete(id);
      }
    }

    if (selectedTextId && !incomingIds.has(selectedTextId)) {
      selectedTextId = null;
      options.onSelectText(null);
    }
    if (editingTextId && !incomingIds.has(editingTextId)) {
      editingTextId = null;
    }

    for (const item of latestTextItems) {
      let box = textBoxes.get(item.id);
      if (!box) {
        box = createTextBoxElement(item);
        textBoxes.set(item.id, box);
        textLayer.appendChild(box);
      }
      const display = box.querySelector<HTMLDivElement>('.annot-text-display');
      const ta = box.querySelector<HTMLTextAreaElement>('.annot-text-input');
      if (display) {
        display.textContent = item.text || 'Type text...';
      }
      if (ta && (document.activeElement !== ta || ta.value !== item.text)) {
        ta.value = item.text;
      }
    }

    refreshTextBoxStates();
  };

  const drawFrame = (nowMs: number) => {
    const state = options.getToolState();
    layerEl.dataset.tool = state.tool;
    layerEl.dataset.drawing = dragging ? 'true' : 'false';

    if (!visible || !state.active) {
      clearCanvas();
      stopLoop();
      return false;
    }

    const rect = layerEl.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 2 || h < 2) {
      layerEl.dataset.previewActive = 'false';
      return false;
    }

    const showHover =
      !dragging &&
      hoverPt !== null &&
      hoverPointerType !== 'touch' &&
      !(state.tool === 'text' && editingTextId !== null);
    const hasPreview = dragging || showHover;
    layerEl.dataset.previewActive = hasPreview ? 'true' : 'false';

    if (!hasPreview) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      return false;
    }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const backingW = Math.max(1, Math.round(w * dpr));
    const backingH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    const dt = lastFrameMs > 0 ? Math.min(64, nowMs - lastFrameMs) : 16;
    lastFrameMs = nowMs;
    const reduced = prefersReducedMotion();
    if (!reduced) {
      dashPhase = (dashPhase + dt * 0.036) % 24;
    }
    const pulse = reduced ? 0 : Math.sin(nowMs * 0.01);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const baseScale = Math.max(w, h) / 1000;

    if (state.tool === 'redact') {
      if (dragging && dragStartPt && currentPt) {
        const rx = Math.min(dragStartPt.x, currentPt.x) * w;
        const ry = Math.min(dragStartPt.y, currentPt.y) * h;
        const rw = Math.abs(currentPt.x - dragStartPt.x) * w;
        const rh = Math.abs(currentPt.y - dragStartPt.y) * h;

        ctx.save();
        ctx.fillStyle = state.color;
        ctx.globalAlpha = 0.78;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.restore();

        ctx.save();
        ctx.strokeStyle = '#FAF5EB';
        ctx.lineWidth = 2;
        ctx.strokeRect(rx, ry, rw, rh);

        ctx.strokeStyle = '#181A19';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([7, 5]);
        ctx.lineDashOffset = -dashPhase;
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);

        ctx.strokeStyle = '#EE3C30';
        ctx.lineWidth = 2.5;
        drawCornerBrackets(ctx, rx, ry, rw, rh, 10);

        if (rw >= 64 && rh >= 24) {
          const badge = `${Math.round((rw / w) * 100)}% x ${Math.round((rh / h) * 100)}%`;
          ctx.font = '700 11px sans-serif';
          const tw = ctx.measureText(badge).width;
          const bx = rx + 6;
          const by = ry + 6;
          ctx.fillStyle = '#181A19';
          ctx.fillRect(bx, by, tw + 10, 18);
          ctx.fillStyle = '#FAF5EB';
          ctx.textBaseline = 'middle';
          ctx.fillText(badge, bx + 5, by + 9.5);
        }
        ctx.restore();
      } else if (hoverPt) {
        const cx = hoverPt.x * w;
        const cy = hoverPt.y * h;
        const box = 22 + pulse * 1.5;
        const half = box / 2;
        ctx.save();
        ctx.strokeStyle = '#FAF5EB';
        ctx.lineWidth = 3.5;
        drawCornerBrackets(ctx, cx - half, cy - half, box, box, 7);
        ctx.strokeStyle = state.color;
        ctx.lineWidth = 2;
        drawCornerBrackets(ctx, cx - half, cy - half, box, box, 7);
        ctx.restore();
      }
    } else if (state.tool === 'ink') {
      const strokePx = Math.max(2, Math.max(3, Math.round(state.size * 0.45)) * baseScale);
      if (dragging && liveInkPoints.length > 0) {
        ctx.save();
        ctx.strokeStyle = state.color;
        ctx.lineWidth = strokePx;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(liveInkPoints[0].x * w, liveInkPoints[0].y * h);
        if (liveInkPoints.length === 1) {
          ctx.lineTo(liveInkPoints[0].x * w + 0.5, liveInkPoints[0].y * h);
        } else {
          for (let i = 1; i < liveInkPoints.length - 1; i++) {
            const xc = ((liveInkPoints[i].x + liveInkPoints[i + 1].x) * 0.5) * w;
            const yc = ((liveInkPoints[i].y + liveInkPoints[i + 1].y) * 0.5) * h;
            ctx.quadraticCurveTo(liveInkPoints[i].x * w, liveInkPoints[i].y * h, xc, yc);
          }
          const tail = liveInkPoints[liveInkPoints.length - 1];
          ctx.lineTo(tail.x * w, tail.y * h);
        }
        ctx.stroke();

        const tip = currentPt ?? liveInkPoints[liveInkPoints.length - 1];
        const ringR = Math.max(5, strokePx * 0.5 + 4 + pulse * 1.5);
        ctx.beginPath();
        ctx.arc(tip.x * w, tip.y * h, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = '#FAF5EB';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.strokeStyle = '#EE3C30';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      } else if (hoverPt) {
        const cx = hoverPt.x * w;
        const cy = hoverPt.y * h;
        const radius = Math.max(3.5, strokePx * 0.5);
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.fillStyle = state.color;
        ctx.globalAlpha = 0.85;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#FAF5EB';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.strokeStyle = '#181A19';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      }
    } else if (state.tool === 'text' && hoverPt) {
      const fontPx = Math.max(14, Math.round(Math.max(16, state.size * 1.4) * baseScale));
      const px = hoverPt.x * w;
      const py = hoverPt.y * h;
      const blinkAlpha = reduced ? 0.9 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(nowMs * 0.01));

      ctx.save();
      ctx.globalAlpha = blinkAlpha;
      ctx.strokeStyle = '#FAF5EB';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(px, py + fontPx);
      ctx.stroke();

      ctx.strokeStyle = state.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(px, py + fontPx);
      ctx.stroke();

      ctx.globalAlpha = 1;
      ctx.fillStyle = '#181A19';
      ctx.fillRect(px + 5, py - 2, 16, 16);
      ctx.fillStyle = '#FAF5EB';
      ctx.font = '800 11px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('T', px + 13, py + 6.5);
      ctx.restore();
    }

    return !reduced;
  };

  const ensureTicking = () => {
    const shouldAnimate = drawFrame(performance.now());
    if (shouldAnimate && rafId === null) {
      const tick = (ts: number) => {
        const keepGoing = drawFrame(ts);
        if (keepGoing && visible && (dragging || hoverPt !== null)) {
          rafId = requestAnimationFrame(tick);
        } else {
          rafId = null;
        }
      };
      rafId = requestAnimationFrame(tick);
    } else if (!shouldAnimate) {
      stopLoop();
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    const state = options.getToolState();
    if (!visible || !state.active || (e.button !== 0 && e.pointerType === 'mouse')) return;

    const pt = toNormalized(e);
    hoverPointerType = e.pointerType || 'mouse';
    hoverPt = pt;

    if (state.tool === 'text') {
      e.preventDefault();
      if (editingTextId !== null) {
        finishEditing(true);
        ensureTicking();
        return;
      }
      if (selectedTextId !== null) {
        selectedTextId = null;
        options.onSelectText(null);
        refreshTextBoxStates();
        ensureTicking();
        return;
      }

      const clamped = clampBoxCoords(pt.x, pt.y);
      const created: TextAnnotation = {
        id: options.createId(),
        kind: 'text',
        x: clamped.x,
        y: clamped.y,
        text: '',
        fontSize: Math.max(16, state.size * 1.4),
        color: state.color,
      };
      latestTextItems = [...latestTextItems, created];
      options.onCreateText(created);
      syncTextItems(latestTextItems);
      enterEditMode(created.id);
      ensureTicking();
      return;
    }

    e.preventDefault();
    dragging = true;
    activePointerId = e.pointerId;
    dragStartPt = pt;
    currentPt = pt;
    liveInkPoints = [pt];
    if (typeof layerEl.setPointerCapture === 'function') {
      try {
        layerEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic mouse events without active pointer capture.
      }
    }
    ensureTicking();
  };

  const onPointerMove = (e: PointerEvent) => {
    const state = options.getToolState();
    if (!visible || !state.active) return;
    const pt = toNormalized(e);
    hoverPointerType = e.pointerType || 'mouse';
    hoverPt = pt;
    if (dragging) {
      currentPt = pt;
      if (state.tool === 'ink') {
        liveInkPoints.push(pt);
      }
    }
    ensureTicking();
  };

  const finishPointer = (e: PointerEvent) => {
    if (!dragging || !dragStartPt) return;
    const state = options.getToolState();
    const endPt = toNormalized(e);
    const start = dragStartPt;
    const capturedPts = liveInkPoints;

    dragging = false;
    dragStartPt = null;
    currentPt = null;
    liveInkPoints = [];
    if (activePointerId !== null && typeof layerEl.releasePointerCapture === 'function') {
      try {
        if (layerEl.hasPointerCapture?.(activePointerId)) {
          layerEl.releasePointerCapture(activePointerId);
        }
      } catch {
        // Ignore capture release errors.
      }
    }
    activePointerId = null;

    let committed: AnnotationItem | null = null;
    if (state.tool === 'redact') {
      const x = Math.min(start.x, endPt.x);
      const y = Math.min(start.y, endPt.y);
      const w = Math.abs(endPt.x - start.x);
      const h = Math.abs(endPt.y - start.y);
      if (w >= 0.015 && h >= 0.015) {
        committed = {
          id: options.createId(),
          kind: 'redact',
          x,
          y,
          width: w,
          height: h,
          color: state.color,
        };
      }
    } else if (state.tool === 'ink') {
      const pts =
        capturedPts.length > 1
          ? capturedPts
          : [start, { x: clamp01(start.x + 0.02), y: start.y }];
      committed = {
        id: options.createId(),
        kind: 'ink',
        points: pts,
        strokeWidth: Math.max(3, Math.round(state.size * 0.45)),
        color: state.color,
      };
    }

    if (committed) {
      options.onCommit(committed);
      flashCommit(committed);
    }

    if (e.type === 'pointercancel') {
      hoverPt = null;
    }
    ensureTicking();
  };

  const onPointerLeave = () => {
    if (!dragging) {
      hoverPt = null;
      clearCanvas();
      stopLoop();
    }
  };

  layerEl.addEventListener('pointerdown', onPointerDown);
  layerEl.addEventListener('pointermove', onPointerMove);
  layerEl.addEventListener('pointerup', finishPointer);
  layerEl.addEventListener('pointercancel', finishPointer);
  layerEl.addEventListener('pointerleave', onPointerLeave);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      if (visible) refreshTextBoxStates();
    });
    resizeObserver.observe(layerEl);
  }

  return {
    setVisible(nextVisible: boolean) {
      if (!nextVisible && editingTextId) {
        finishEditing(true);
      }
      visible = nextVisible;
      layerEl.hidden = !nextVisible;
      if (!nextVisible) {
        dragging = false;
        dragStartPt = null;
        currentPt = null;
        hoverPt = null;
        liveInkPoints = [];
        selectedTextId = null;
        editingTextId = null;
        clearCanvas();
        stopLoop();
      } else {
        layerEl.dataset.tool = options.getToolState().tool;
        refreshTextBoxStates();
        drawFrame(performance.now());
      }
    },
    syncTool() {
      const state = options.getToolState();
      layerEl.dataset.tool = state.tool;
      if (state.tool !== 'text' && (editingTextId || selectedTextId)) {
        finishEditing(true);
      }
      if (visible) {
        ensureTicking();
      }
    },
    syncTextItems,
    focusTextById(id: string, startEditing = true) {
      if (startEditing) {
        enterEditMode(id);
      } else {
        const item = latestTextItems.find((t) => t.id === id);
        if (!item) return;
        selectedTextId = id;
        options.onSelectText(item);
        refreshTextBoxStates();
      }
    },
    getSelectedTextId() {
      return selectedTextId;
    },
    clearSelection() {
      finishEditing(true);
    },
    flashCommit,
    destroy() {
      stopLoop();
      resizeObserver?.disconnect();
      layerEl.removeEventListener('pointerdown', onPointerDown);
      layerEl.removeEventListener('pointermove', onPointerMove);
      layerEl.removeEventListener('pointerup', finishPointer);
      layerEl.removeEventListener('pointercancel', finishPointer);
      layerEl.removeEventListener('pointerleave', onPointerLeave);
      canvas.remove();
      textLayer.remove();
      textBoxes.clear();
    },
  };
}
