import { clamp01 } from './geometry';
import type { Quad } from './types';

const CORNER_LABELS = [
  'Geser sudut kiri atas',
  'Geser sudut kanan atas',
  'Geser sudut kanan bawah',
  'Geser sudut kiri bawah',
] as const;

export interface CropOverlayController {
  update: (corners: Quad, sourceCanvas: HTMLCanvasElement, visible: boolean) => void;
  destroy: () => void;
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

  const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  polygon.setAttribute('class', 'crop-polygon');

  svg.append(maskPath, polygon);
  layer.appendChild(svg);

  const loupe = document.createElement('canvas');
  loupe.className = 'crop-loupe';
  loupe.width = 112;
  loupe.height = 112;
  loupe.hidden = true;
  loupe.setAttribute('aria-hidden', 'true');
  layer.appendChild(loupe);

  let currentCorners: Quad = [
    { x: 0.06, y: 0.06 },
    { x: 0.94, y: 0.06 },
    { x: 0.94, y: 0.94 },
    { x: 0.06, y: 0.94 },
  ];
  let activeSourceCanvas: HTMLCanvasElement | null = null;

  const handles: HTMLButtonElement[] = [];

  const drawLoupe = (cornerIndex: number) => {
    if (!activeSourceCanvas) return;
    const ctx = loupe.getContext('2d');
    if (!ctx) return;
    const pt = currentCorners[cornerIndex];
    const sw = activeSourceCanvas.width;
    const sh = activeSourceCanvas.height;
    const regionSize = Math.max(40, Math.round(Math.min(sw, sh) * 0.14));
    const cx = pt.x * sw;
    const cy = pt.y * sh;

    ctx.fillStyle = '#181A19';
    ctx.fillRect(0, 0, loupe.width, loupe.height);
    ctx.drawImage(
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

    ctx.strokeStyle = '#EE3C30';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(loupe.width / 2 - 14, loupe.height / 2);
    ctx.lineTo(loupe.width / 2 + 14, loupe.height / 2);
    ctx.moveTo(loupe.width / 2, loupe.height / 2 - 14);
    ctx.lineTo(loupe.width / 2, loupe.height / 2 + 14);
    ctx.stroke();

    loupe.style.left = pt.x > 0.5 ? '12px' : 'auto';
    loupe.style.right = pt.x > 0.5 ? 'auto' : '12px';
  };

  const syncVisuals = () => {
    const pts = currentCorners.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ');
    polygon.setAttribute('points', pts);
    const polyPath = currentCorners
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`)
      .join(' ');
    maskPath.setAttribute('d', `M0,0 H100 V100 H0 Z ${polyPath} Z`);

    handles.forEach((btn, idx) => {
      const pt = currentCorners[idx];
      btn.style.left = `${(pt.x * 100).toFixed(3)}%`;
      btn.style.top = `${(pt.y * 100).toFixed(3)}%`;
      btn.setAttribute('aria-valuetext', `${Math.round(pt.x * 100)}%, ${Math.round(pt.y * 100)}%`);
    });
  };

  const updateCorner = (idx: number, nextX: number, nextY: number) => {
    const updated = currentCorners.map((p, i) =>
      i === idx ? { x: clamp01(nextX), y: clamp01(nextY) } : { ...p },
    ) as Quad;
    currentCorners = updated;
    syncVisuals();
    onChange(updated);
  };

  for (let i = 0; i < 4; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crop-handle';
    btn.dataset.cornerIndex = String(i);
    btn.setAttribute('aria-label', CORNER_LABELS[i]);
    btn.innerHTML = '<span class="crop-handle-dot" aria-hidden="true"></span>';

    let dragging = false;

    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      dragging = true;
      btn.setPointerCapture(e.pointerId);
      loupe.hidden = false;
      drawLoupe(i);
    });

    btn.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = layer.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = (e.clientX - rect.left) / rect.width;
      const ny = (e.clientY - rect.top) / rect.height;
      updateCorner(i, nx, ny);
      drawLoupe(i);
    });

    const stopDrag = () => {
      if (!dragging) return;
      dragging = false;
      loupe.hidden = true;
    };
    btn.addEventListener('pointerup', stopDrag);
    btn.addEventListener('pointercancel', stopDrag);

    btn.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.05 : 0.01;
      const cur = currentCorners[i];
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        updateCorner(i, cur.x - step, cur.y);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        updateCorner(i, cur.x + step, cur.y);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        updateCorner(i, cur.x, cur.y - step);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        updateCorner(i, cur.x, cur.y + step);
      }
    });

    handles.push(btn);
    layer.appendChild(btn);
  }

  container.appendChild(layer);

  return {
    update(corners: Quad, sourceCanvas: HTMLCanvasElement, visible: boolean) {
      currentCorners = corners.map((p) => ({ ...p })) as Quad;
      activeSourceCanvas = sourceCanvas;
      layer.hidden = !visible;
      if (visible) {
        syncVisuals();
      } else {
        loupe.hidden = true;
      }
    },
    destroy() {
      layer.remove();
    },
  };
}
