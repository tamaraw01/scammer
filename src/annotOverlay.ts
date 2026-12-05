import { clamp01 } from './geometry';
import type { AnnotationItem, AnnotationTool, Point } from './types';

export interface AnnotToolState {
  tool: AnnotationTool;
  color: string;
  size: number;
  text: string;
  active: boolean;
}

export interface AnnotOverlayOptions {
  getToolState: () => AnnotToolState;
  onCommit: (item: AnnotationItem) => void;
  createId: () => string;
}

export interface AnnotOverlayController {
  setVisible: (visible: boolean) => void;
  syncTool: () => void;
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
  // TL
  ctx.moveTo(x, y + len);
  ctx.lineTo(x, y);
  ctx.lineTo(x + len, y);
  // TR
  ctx.moveTo(x + w - len, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + len);
  // BR
  ctx.moveTo(x + w, y + h - len);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w - len, y + h);
  // BL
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
  layerEl.appendChild(canvas);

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

    const showHover = !dragging && hoverPt !== null && hoverPointerType !== 'touch';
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
    } else if (state.tool === 'text') {
      const pt = dragging ? currentPt : hoverPt;
      if (pt) {
        const label = state.text.trim() || 'CATATAN';
        const fontPx = Math.max(12, Math.round(Math.max(16, state.size * 1.4) * baseScale));
        const px = pt.x * w;
        const py = pt.y * h;

        ctx.save();
        ctx.font = `600 ${fontPx}px sans-serif`;
        ctx.textBaseline = 'top';
        const textWidth = Math.max(24, ctx.measureText(label).width);
        const padX = 8;
        const padY = 5;
        const boxX = px - padX;
        const boxY = py - padY;
        const boxW = textWidth + padX * 2;
        const boxH = fontPx + padY * 2;

        ctx.fillStyle = 'rgba(250, 245, 235, 0.72)';
        ctx.fillRect(boxX, boxY, boxW, boxH);

        ctx.strokeStyle = '#181A19';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.lineDashOffset = -dashPhase;
        ctx.strokeRect(boxX, boxY, boxW, boxH);
        ctx.setLineDash([]);

        ctx.fillStyle = state.color;
        ctx.globalAlpha = dragging ? 0.96 : 0.82;
        ctx.fillText(label, px, py);
        ctx.globalAlpha = 1;

        ctx.fillStyle = '#EE3C30';
        ctx.fillRect(px - 3, py - 3, 6, 6);
        ctx.restore();
      }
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
    const textLen = item.kind === 'text' ? item.text.length : 4;
    const estW = Math.min(0.45, Math.max(0.12, textLen * 0.022));
    const estH = 0.06;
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

  const onPointerDown = (e: PointerEvent) => {
    const state = options.getToolState();
    if (!visible || !state.active || (e.button !== 0 && e.pointerType === 'mouse')) return;
    e.preventDefault();
    const pt = toNormalized(e);
    dragging = true;
    activePointerId = e.pointerId;
    dragStartPt = pt;
    currentPt = pt;
    hoverPt = pt;
    hoverPointerType = e.pointerType || 'mouse';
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
        // Ignore if capture was already released.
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
    } else {
      const text = state.text.trim() || 'CATATAN';
      committed = {
        id: options.createId(),
        kind: 'text',
        x: endPt.x,
        y: endPt.y,
        text,
        fontSize: Math.max(16, state.size * 1.4),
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

  return {
    setVisible(nextVisible: boolean) {
      visible = nextVisible;
      layerEl.hidden = !nextVisible;
      if (!nextVisible) {
        dragging = false;
        dragStartPt = null;
        currentPt = null;
        hoverPt = null;
        liveInkPoints = [];
        clearCanvas();
        stopLoop();
      } else {
        layerEl.dataset.tool = options.getToolState().tool;
        drawFrame(performance.now());
      }
    },
    syncTool() {
      const state = options.getToolState();
      layerEl.dataset.tool = state.tool;
      if (visible) {
        ensureTicking();
      }
    },
    flashCommit,
    destroy() {
      stopLoop();
      layerEl.removeEventListener('pointerdown', onPointerDown);
      layerEl.removeEventListener('pointermove', onPointerMove);
      layerEl.removeEventListener('pointerup', finishPointer);
      layerEl.removeEventListener('pointercancel', finishPointer);
      layerEl.removeEventListener('pointerleave', onPointerLeave);
      canvas.remove();
    },
  };
}
