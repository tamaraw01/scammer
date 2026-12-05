import { dataUrlToUint8Array, type RenderedPdfPage } from './pdfExporter';
import { processPageAccelerated } from './rustEngine';
import {
  DEFAULT_ADJUSTMENTS,
  FILTER_META,
  type AnnotationItem,
  type FilterPreset,
  type PdfExportOptions,
  type ScanPage,
} from './types';

interface DecodedSourceCacheEntry {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  img: HTMLImageElement;
}

const sourceCache = new Map<string, DecodedSourceCacheEntry>();

export async function getDecodedSource(page: ScanPage): Promise<DecodedSourceCacheEntry> {
  const cached = sourceCache.get(page.sourceDataUrl);
  if (cached) return cached;

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error(`Gagal memuat sumber halaman ${page.name}`));
    el.src = page.sourceDataUrl;
  });

  const offscreen = document.createElement('canvas');
  offscreen.width = page.sourceWidth;
  offscreen.height = page.sourceHeight;
  const ctx = offscreen.getContext('2d');
  if (!ctx) throw new Error('Kanvas 2D tidak tersedia.');
  ctx.drawImage(img, 0, 0, page.sourceWidth, page.sourceHeight);
  const imageData = ctx.getImageData(0, 0, page.sourceWidth, page.sourceHeight);
  offscreen.width = 0;
  offscreen.height = 0;

  if (sourceCache.size >= 4) {
    const firstKey = sourceCache.keys().next().value;
    if (firstKey !== undefined) sourceCache.delete(firstKey);
  }
  const entry: DecodedSourceCacheEntry = {
    width: page.sourceWidth,
    height: page.sourceHeight,
    data: imageData.data,
    img,
  };
  sourceCache.set(page.sourceDataUrl, entry);
  return entry;
}

export function drawAnnotationsOnContext(
  ctx: CanvasRenderingContext2D,
  annotations: AnnotationItem[],
  width: number,
  height: number,
): void {
  const baseScale = Math.max(width, height) / 1000;
  for (const item of annotations) {
    if (item.kind === 'redact') {
      ctx.fillStyle = item.color;
      ctx.fillRect(item.x * width, item.y * height, item.width * width, item.height * height);
    } else if (item.kind === 'ink' && item.points.length > 0) {
      ctx.save();
      ctx.strokeStyle = item.color;
      ctx.lineWidth = Math.max(1.5, item.strokeWidth * baseScale);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(item.points[0].x * width, item.points[0].y * height);
      for (let i = 1; i < item.points.length; i++) {
        ctx.lineTo(item.points[i].x * width, item.points[i].y * height);
      }
      ctx.stroke();
      ctx.restore();
    } else if (item.kind === 'text' && item.text.trim()) {
      ctx.save();
      ctx.fillStyle = item.color;
      const fontPx = Math.max(12, Math.round(item.fontSize * baseScale));
      ctx.font = `600 ${fontPx}px sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(item.text, item.x * width, item.y * height);
      ctx.restore();
    }
  }
}

export function drawWatermarkOnContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  text: string,
  opacity: number,
  tiled: boolean,
): void {
  const cleanText = text.trim();
  if (!cleanText) return;
  ctx.save();
  ctx.globalAlpha = Math.max(0.05, Math.min(0.65, opacity));
  ctx.fillStyle = '#181A1B';
  const fontSize = Math.max(18, Math.round(Math.min(width, height) * (tiled ? 0.045 : 0.07)));
  ctx.font = `700 ${fontSize}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  if (tiled) {
    const stepX = Math.max(fontSize * 5, width / 3);
    const stepY = Math.max(fontSize * 3.5, height / 4);
    for (let y = stepY * 0.5; y < height; y += stepY) {
      for (let x = stepX * 0.5; x < width; x += stepX) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(-0.45);
        ctx.fillText(cleanText, 0, 0);
        ctx.restore();
      }
    }
  } else {
    ctx.translate(width * 0.5, height * 0.5);
    ctx.rotate(-0.45);
    ctx.fillText(cleanText, 0, 0);
  }
  ctx.restore();
}

export async function renderSourcePreview(page: ScanPage, canvas: HTMLCanvasElement): Promise<void> {
  const decoded = await getDecodedSource(page);
  canvas.width = decoded.width;
  canvas.height = decoded.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(decoded.img, 0, 0, decoded.width, decoded.height);
}

export async function renderProcessedPage(
  page: ScanPage,
  canvas: HTMLCanvasElement,
  options?: { maxDim?: number; compareOriginal?: boolean; watermark?: Pick<PdfExportOptions, 'watermarkEnabled' | 'watermarkText' | 'watermarkOpacity' | 'watermarkTiled'> },
): Promise<{ width: number; height: number }> {
  const decoded = await getDecodedSource(page);
  const maxDim = options?.maxDim ?? 1400;
  const preset = options?.compareOriginal ? 'original' : page.preset;
  const adjustments = options?.compareOriginal ? DEFAULT_ADJUSTMENTS : page.adjustments;
  const rotated = await processPageAccelerated(
    decoded.data,
    decoded.width,
    decoded.height,
    page.corners,
    maxDim,
    preset,
    adjustments,
    page.rotation,
  );

  canvas.width = rotated.width;
  canvas.height = rotated.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { width: rotated.width, height: rotated.height };

  const outImageData = new ImageData(new Uint8ClampedArray(rotated.data), rotated.width, rotated.height);
  ctx.putImageData(outImageData, 0, 0);
  drawAnnotationsOnContext(ctx, page.annotations, rotated.width, rotated.height);

  if (options?.watermark?.watermarkEnabled) {
    drawWatermarkOnContext(
      ctx,
      rotated.width,
      rotated.height,
      options.watermark.watermarkText,
      options.watermark.watermarkOpacity,
      options.watermark.watermarkTiled,
    );
  }

  return { width: rotated.width, height: rotated.height };
}

export async function generatePageThumbnail(page: ScanPage, maxDim = 220): Promise<string> {
  const canvas = document.createElement('canvas');
  try {
    await renderProcessedPage(page, canvas, { maxDim });
    return canvas.toDataURL('image/jpeg', 0.8);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function generateFilterPreviews(page: ScanPage, maxDim = 96): Promise<Map<FilterPreset, string>> {
  const results = new Map<FilterPreset, string>();
  const canvas = document.createElement('canvas');
  try {
    for (const meta of FILTER_META) {
      const samplePage: ScanPage = {
        ...page,
        preset: meta.id,
        adjustments: { ...DEFAULT_ADJUSTMENTS },
        annotations: [],
      };
      await renderProcessedPage(samplePage, canvas, { maxDim });
      results.set(meta.id, canvas.toDataURL('image/jpeg', 0.72));
    }
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
  return results;
}

export async function renderPageForPdfExport(
  page: ScanPage,
  pdfOptions: PdfExportOptions,
): Promise<RenderedPdfPage> {
  const canvas = document.createElement('canvas');
  const dims = await renderProcessedPage(page, canvas, {
    maxDim: 1800,
    watermark: pdfOptions,
  });
  const dataUrl = canvas.toDataURL('image/jpeg', pdfOptions.jpegQuality);
  return {
    jpegBytes: dataUrlToUint8Array(dataUrl),
    pixelWidth: dims.width,
    pixelHeight: dims.height,
  };
}
