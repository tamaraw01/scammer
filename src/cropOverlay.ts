import { clamp01, translateQuadEdge, type EdgeIndex } from './geometry';
import type { Point, Quad, Rotation } from './types';

const CORNER_LABELS = [
  'Drag top-left corner',
  'Drag top-right corner',
  'Drag bottom-right corner',
  'Drag bottom-left corner',
] as const;

const EDGE_LABELS = [
  'Drag top edge',
  'Drag right edge',
  'Drag bottom edge',
  'Drag left edge',
] as const;

export interface CropOverlayController {
  update: (corners: Quad, sourceCanvas: HTMLCanvasElement, visible: boolean, rotation?: Rotation) => void;
  destroy: () => void;
}

// Corner drags and edge math run in display space; stored corners stay in source space.
export function toDisplay(p: Point, rotation: Rotation): Point {
  if (rotation === 90) return { x: 1 - p.y, y: p.x };
  if (rotation === 180) return { x: 1 - p.x, y: 1 - p.y };
  if (rotation === 270) return { x: p.y, y: 1 - p.x };
  return { x: p.x, y: p.y };
}

export function fromDisplay(p: Point, rotation: Rotation): Point {
  if (rotation === 90) return { x: p.y, y: 1 - p.x };
  if (rotation === 180) return { x: 1 - p.x, y: 1 - p.y };
  if (rotation === 270) return { x: 1 - p.y, y: p.x };
  return { x: p.x, y: p.y };
}

function cursorForEdgeAngle(angleDeg: number): string {
  const norm = ((angleDeg % 180) + 180) % 180;
  if (norm < 22.5 || norm >= 157.5) return 'ns-resize';
  if (norm < 67.5) return 'nesw-resize';
  if (norm < 112.5) return 'ew-resize';
  return 'nwse-resize';
}

export function createCropOverlay(
  container: HTMLElement,
  onChange: (nextCorners: Quad) => void,
): CropOverlayController {
  const layer = document.createElement('div');
  layer.className = 'crop-overlay';
  layer.hidden = true;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'crop-svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const maskPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  maskPath.setAttribute('class', 'crop-shade');
  maskPath.setAttribute('fill-rule', 'evenodd');

  const edgeHighlights: SVGLineElement[] = [];
  for (let i = 0; i < 4; i++) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('class', 'crop-edge-highlight');
    line.dataset.edgeHighlight = String(i);
    edgeHighlights.push(line);
  }

  const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  polygon.setAttribute('class', 'crop-polygon');

  const edgeHitLines: SVGLineElement[] = [];
  for (let i = 0; i < 4; i++) {
    const hit = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    hit.setAttribute('class', 'crop-edge-hit');
    hit.dataset.edgeIndex = String(i);
    edgeHitLines.push(hit);
  }

  svg.append(maskPath, ...edgeHighlights, polygon, ...edgeHitLines);
  layer.appendChild(svg);

  const loupe = document.createElement('canvas');
  loupe.className = 'crop-loupe';
  loupe.width = 112;
  loupe.height = 112;
  loupe.hidden = true;
  loupe.setAttribute('aria-hidden', 'true');
  layer.appendChild(loupe);
  const loupeCtx = loupe.getContext('2d');

  let currentCorners: Quad = [
    { x: 0.06, y: 0.06 },
    { x: 0.94, y: 0.06 },
    { x: 0.94, y: 0.94 },
    { x: 0.06, y: 0.94 },
  ];
  let activeSourceCanvas: HTMLCanvasElement | null = null;
  let activeEdgeDrag: EdgeIndex | null = null;
  let activeRotation: Rotation = 0;
  let cachedRect: DOMRect | null = null;
  let pendingRaf = 0;
  let pendingLoupe: { pt: Point; edgeAngleRad?: number } | null = null;

  const displayCorners = (corners: Quad): Quad =>
    corners.map((p) => toDisplay(p, activeRotation)) as Quad;

  const edgeHandles: HTMLButtonElement[] = [];
  const cornerHandles: HTMLButtonElement[] = [];

  const measureLayerRect = (): DOMRect => {
    const rect = layer.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      cachedRect = rect;
    }
    return rect;
  };

  const getLayerAspect = (): number => {
    if (cachedRect && cachedRect.width > 0 && cachedRect.height > 0) {
      return cachedRect.width / cachedRect.height;
    }
    if (activeSourceCanvas && activeSourceCanvas.width > 0 && activeSourceCanvas.height > 0) {
      return activeSourceCanvas.width / activeSourceCanvas.height;
    }
    return 1;
  };

  const drawLoupeAt = (pt: Point, edgeAngleRad?: number) => {
    if (!activeSourceCanvas || !loupeCtx) return;
    const sw = activeSourceCanvas.width;
    const sh = activeSourceCanvas.height;
    const regionSize = Math.max(40, Math.round(Math.min(sw, sh) * 0.14));
    const cx = pt.x * sw;
    const cy = pt.y * sh;

    loupeCtx.fillStyle = '#181A19';
    loupeCtx.fillRect(0, 0, loupe.width, loupe.height);
    loupeCtx.drawImage(
      activeSourceCanvas,
      cx - regionSize / 2,
      cy - regionSize / 2,
      regionSize,
      regionSize,
      0,
      0,
      loupe.width,
      loupe.height,
    );

    const mid = loupe.width / 2;
    loupeCtx.beginPath();
    if (edgeAngleRad !== undefined) {
      const cos = Math.cos(edgeAngleRad);
      const sin = Math.sin(edgeAngleRad);
      loupeCtx.moveTo(mid - cos * 28, mid - sin * 28);
      loupeCtx.lineTo(mid + cos * 28, mid + sin * 28);
      loupeCtx.moveTo(mid + sin * 7, mid - cos * 7);
      loupeCtx.lineTo(mid - sin * 7, mid + cos * 7);
    } else {
      loupeCtx.moveTo(mid - 14, mid);
      loupeCtx.lineTo(mid + 14, mid);
      loupeCtx.moveTo(mid, mid - 14);
      loupeCtx.lineTo(mid, mid + 14);
    }
    loupeCtx.strokeStyle = '#FFFFFF';
    loupeCtx.lineWidth = 4;
    loupeCtx.stroke();
    loupeCtx.strokeStyle = '#EE3C30';
    loupeCtx.lineWidth = 2;
    loupeCtx.stroke();

    loupe.style.left = pt.x > 0.5 ? '12px' : 'auto';
    loupe.style.right = pt.x > 0.5 ? 'auto' : '12px';
    if (pt.y < 0.38) {
      loupe.style.top = 'auto';
      loupe.style.bottom = '12px';
    } else {
      loupe.style.top = '12px';
      loupe.style.bottom = 'auto';
    }
  };

  const syncVisuals = () => {
    const shown = displayCorners(currentCorners);
    const pts = shown.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');
    polygon.setAttribute('points', pts);
    const polyPath = shown
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
      .join(' ');
    maskPath.setAttribute('d', `M0,0 H100 V100 H0 Z ${polyPath} Z`);

    const rotSteps = (activeRotation / 90) % 4;
    const aspect = getLayerAspect();
    for (let i = 0; i < 4; i++) {
      const a = shown[i];
      const b = shown[(i + 1) % 4];
      const x1 = (a.x * 100).toFixed(2);
      const y1 = (a.y * 100).toFixed(2);
      const x2 = (b.x * 100).toFixed(2);
      const y2 = (b.y * 100).toFixed(2);

      for (const el of [edgeHighlights[i], edgeHitLines[i]]) {
        el.setAttribute('x1', x1);
        el.setAttribute('y1', y1);
        el.setAttribute('x2', x2);
        el.setAttribute('y2', y2);
      }

      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const angleDeg = Math.atan2(b.y - a.y, (b.x - a.x) * aspect) * (180 / Math.PI);
      const cursor = cursorForEdgeAngle(angleDeg);

      edgeHitLines[i].style.cursor = cursor;
      const btn = edgeHandles[i];
      btn.style.left = `${(mx * 100).toFixed(3)}%`;
      btn.style.top = `${(my * 100).toFixed(3)}%`;
      btn.style.cursor = cursor;
      btn.style.setProperty('--edge-angle', `${angleDeg.toFixed(2)}deg`);
      btn.setAttribute('aria-label', EDGE_LABELS[(i + rotSteps) % 4]);
      btn.setAttribute('aria-valuetext', `${Math.round(mx * 100)}%, ${Math.round(my * 100)}%`);
    }

    cornerHandles.forEach((btn, idx) => {
      const pt = shown[idx];
      btn.style.left = `${(pt.x * 100).toFixed(3)}%`;
      btn.style.top = `${(pt.y * 100).toFixed(3)}%`;
      btn.setAttribute('aria-label', CORNER_LABELS[(idx + rotSteps) % 4]);
      btn.setAttribute('aria-valuetext', `${Math.round(pt.x * 100)}%, ${Math.round(pt.y * 100)}%`);
    });
  };

  const cancelScheduledFrame = () => {
    if (pendingRaf !== 0) {
      cancelAnimationFrame(pendingRaf);
      pendingRaf = 0;
    }
    pendingLoupe = null;
  };

  const scheduleDragVisuals = (loupeSpec?: { pt: Point; edgeAngleRad?: number }) => {
    pendingLoupe = loupeSpec ?? null;
    if (pendingRaf !== 0) return;
    pendingRaf = requestAnimationFrame(() => {
      pendingRaf = 0;
      syncVisuals();
      if (pendingLoupe && !loupe.hidden) {
        drawLoupeAt(pendingLoupe.pt, pendingLoupe.edgeAngleRad);
      }
      pendingLoupe = null;
    });
  };

  const applyCorners = (nextCorners: Quad, commit = true) => {
    currentCorners = nextCorners;
    if (commit) {
      cancelScheduledFrame();
      syncVisuals();
      onChange(nextCorners);
    }
  };

  const setCornerPreview = (idx: number, nextX: number, nextY: number) => {
    currentCorners = currentCorners.map((p, i) =>
      i === idx ? { x: clamp01(nextX), y: clamp01(nextY) } : { ...p },
    ) as Quad;
  };

  const updateCorner = (idx: number, nextX: number, nextY: number) => {
    setCornerPreview(idx, nextX, nextY);
    applyCorners(currentCorners, true);
  };

  const edgeFocusPoint = (corners: Quad, edgeIndex: EdgeIndex, u: number): { pt: Point; angleRad: number } => {
    const shown = displayCorners(corners);
    const a = shown[edgeIndex];
    const b = shown[(edgeIndex + 1) % 4];
    const aspect = getLayerAspect();
    return {
      pt: {
        x: a.x + (b.x - a.x) * u,
        y: a.y + (b.y - a.y) * u,
      },
      angleRad: Math.atan2(b.y - a.y, (b.x - a.x) * aspect),
    };
  };

  const wireEdgeInteractions = (target: Element, edgeIndex: EdgeIndex, useMidpointForLoupe: boolean) => {
    let dragging = false;
    let dirty = false;
    let startCorners: Quad | null = null;
    let startPointer: Point | null = null;
    let loupeFraction = 0.5;

    target.addEventListener('pointerenter', () => {
      if (activeEdgeDrag === null) {
        layer.dataset.activeEdge = String(edgeIndex);
      }
    });

    target.addEventListener('pointerleave', () => {
      if (activeEdgeDrag === null && layer.dataset.activeEdge === String(edgeIndex)) {
        delete layer.dataset.activeEdge;
      }
    });

    target.addEventListener('pointerdown', (ev) => {
      const e = ev as PointerEvent;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const rect = measureLayerRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      e.preventDefault();
      e.stopPropagation();
      const nx = (e.clientX - rect.left) / rect.width;
      const ny = (e.clientY - rect.top) / rect.height;

      dragging = true;
      dirty = false;
      activeEdgeDrag = edgeIndex;
      startCorners = currentCorners.map((p) => ({ ...p })) as Quad;
      startPointer = { x: nx, y: ny };

      if (useMidpointForLoupe) {
        loupeFraction = 0.5;
      } else {
        const shown = displayCorners(startCorners);
        const a = shown[edgeIndex];
        const b = shown[(edgeIndex + 1) % 4];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len2 = dx * dx + dy * dy;
        const rawU = len2 > 1e-6 ? ((nx - a.x) * dx + (ny - a.y) * dy) / len2 : 0.5;
        loupeFraction = Math.min(Math.max(rawU, 0.15), 0.85);
      }

      target.setPointerCapture(e.pointerId);
      layer.dataset.activeEdge = String(edgeIndex);
      layer.dataset.dragging = 'true';
      loupe.hidden = false;
      const { pt, angleRad } = edgeFocusPoint(currentCorners, edgeIndex, loupeFraction);
      drawLoupeAt(pt, angleRad);
    });

    target.addEventListener('pointermove', (ev) => {
      if (!dragging || !startCorners || !startPointer) return;
      const rect = cachedRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const e = ev as PointerEvent;

      const nx = (e.clientX - rect.left) / rect.width;
      const ny = (e.clientY - rect.top) / rect.height;
      const shown = displayCorners(startCorners);
      const moved = translateQuadEdge(
        shown,
        edgeIndex,
        nx - startPointer.x,
        ny - startPointer.y,
        rect.width / rect.height,
      );
      currentCorners = moved.map((p) => fromDisplay(p, activeRotation)) as Quad;
      dirty = true;
      const { pt, angleRad } = edgeFocusPoint(currentCorners, edgeIndex, loupeFraction);
      scheduleDragVisuals({ pt, edgeAngleRad: angleRad });
    });

    const stopEdgeDrag = () => {
      if (!dragging) return;
      dragging = false;
      startCorners = null;
      startPointer = null;
      if (activeEdgeDrag === edgeIndex) {
        activeEdgeDrag = null;
      }
      delete layer.dataset.dragging;
      delete layer.dataset.activeEdge;
      loupe.hidden = true;
      cancelScheduledFrame();
      syncVisuals();
      if (dirty) {
        dirty = false;
        onChange(currentCorners);
      }
    };

    target.addEventListener('pointerup', stopEdgeDrag);
    target.addEventListener('pointercancel', stopEdgeDrag);
  };

  for (let i = 0; i < 4; i++) {
    const edgeIdx = i as EdgeIndex;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crop-edge-handle';
    btn.dataset.edgeIndex = String(edgeIdx);
    btn.setAttribute('aria-label', EDGE_LABELS[edgeIdx]);
    btn.innerHTML = '<span class="crop-edge-bar" aria-hidden="true"></span>';

    wireEdgeInteractions(edgeHitLines[edgeIdx], edgeIdx, false);
    wireEdgeInteractions(btn, edgeIdx, true);

    btn.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.05 : 0.01;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step;
      else if (e.key === 'ArrowDown') dy = step;
      else return;

      e.preventDefault();
      measureLayerRect();
      const moved = translateQuadEdge(displayCorners(currentCorners), edgeIdx, dx, dy, getLayerAspect());
      applyCorners(moved.map((p) => fromDisplay(p, activeRotation)) as Quad, true);
    });

    edgeHandles.push(btn);
    layer.appendChild(btn);
  }

  for (let i = 0; i < 4; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crop-handle';
    btn.dataset.cornerIndex = String(i);
    btn.setAttribute('aria-label', CORNER_LABELS[i]);
    btn.innerHTML = '<span class="crop-handle-dot" aria-hidden="true"></span>';

    let dragging = false;
    let dirty = false;

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const rect = measureLayerRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      dirty = false;
      btn.setPointerCapture(e.pointerId);
      loupe.hidden = false;
      drawLoupeAt(toDisplay(currentCorners[i], activeRotation));
    });

    btn.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = cachedRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const nx = (e.clientX - rect.left) / rect.width;
      const ny = (e.clientY - rect.top) / rect.height;
      const source = fromDisplay({ x: nx, y: ny }, activeRotation);
      setCornerPreview(i, source.x, source.y);
      dirty = true;
      scheduleDragVisuals({ pt: { x: nx, y: ny } });
    });

    const stopDrag = () => {
      if (!dragging) return;
      dragging = false;
      loupe.hidden = true;
      cancelScheduledFrame();
      syncVisuals();
      if (dirty) {
        dirty = false;
        onChange(currentCorners);
      }
    };
    btn.addEventListener('pointerup', stopDrag);
    btn.addEventListener('pointercancel', stopDrag);

    btn.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.05 : 0.01;
      const cur = toDisplay(currentCorners[i], activeRotation);
      let next: Point | null = null;
      if (e.key === 'ArrowLeft') next = { x: cur.x - step, y: cur.y };
      else if (e.key === 'ArrowRight') next = { x: cur.x + step, y: cur.y };
      else if (e.key === 'ArrowUp') next = { x: cur.x, y: cur.y - step };
      else if (e.key === 'ArrowDown') next = { x: cur.x, y: cur.y + step };
      if (!next) return;
      e.preventDefault();
      const source = fromDisplay(next, activeRotation);
      updateCorner(i, source.x, source.y);
    });

    cornerHandles.push(btn);
    layer.appendChild(btn);
  }

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      measureLayerRect();
      if (!layer.hidden) {
        syncVisuals();
      }
    });
    resizeObserver.observe(layer);
  }

  container.appendChild(layer);

  return {
    update(corners: Quad, sourceCanvas: HTMLCanvasElement, visible: boolean, rotation: Rotation = 0) {
      currentCorners = corners.map((p) => ({ ...p })) as Quad;
      activeSourceCanvas = sourceCanvas;
      activeRotation = rotation;
      layer.hidden = !visible;
      if (visible) {
        measureLayerRect();
        syncVisuals();
      } else {
        cancelScheduledFrame();
        activeEdgeDrag = null;
        delete layer.dataset.dragging;
        delete layer.dataset.activeEdge;
        loupe.hidden = true;
      }
    },
    destroy() {
      cancelScheduledFrame();
      resizeObserver?.disconnect();
      layer.remove();
    },
  };
}
