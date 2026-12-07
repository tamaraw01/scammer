import { applyFilterPipeline } from './filters';
import { getFormatMime } from './exportFormats';
import { dataUrlToUint8Array, type RenderedPdfPage } from './pdfExporter';
import { processPageAccelerated } from './rustEngine';
import {
  DEFAULT_ADJUSTMENTS,
  FILTER_META,
  type AnnotationItem,
  type FilterPreset,
  type ImageExportFormat,
  type PdfExportOptions,
  type ScanPage,
  type Rotation,
  type WatermarkOptions,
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
    el.onerror = () => reject(new Error(`Failed to load source for page ${page.name}`));
    el.src = page.sourceDataUrl;
  });

  const offscreen = document.createElement('canvas');
  offscreen.width = page.sourceWidth;
  offscreen.height = page.sourceHeight;
  const ctx = offscreen.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable.');
  ctx.drawImage(img, 0, 0, page.sourceWidth, page.sourceHeight);
  const imageData = ctx.getImageData(0, 0, page.sourceWidth, page.sourceHeight);
  offscreen.width = 0;
  offscreen.height = 0;

  if (sourceCache.size >= 2) {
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

export function clearDecodedSourceCache(keepUrls?: ReadonlySet<string>): void {
  if (!keepUrls || keepUrls.size === 0) {
    sourceCache.clear();
    return;
  }
  for (const key of sourceCache.keys()) {
    if (!keepUrls.has(key)) {
      sourceCache.delete(key);
    }
  }
}

function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');
  if (maxWidth <= 24) return paragraphs;
  const result: string[] = [];

  for (const para of paragraphs) {
    if (!para) {
      result.push('');
      continue;
    }
    let current = '';
    const tokens = para.split(/(\s+)/);
    for (const token of tokens) {
      if (!token) continue;
      const candidate = current + token;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          result.push(current.trimEnd());
          current = token.trimStart();
        } else {
          current = token;
        }
        while (current && ctx.measureText(current).width > maxWidth && current.length > 1) {
          let splitAt = current.length - 1;
          while (splitAt > 1 && ctx.measureText(current.slice(0, splitAt)).width > maxWidth) {
            splitAt--;
          }
          result.push(current.slice(0, splitAt));
          current = current.slice(splitAt);
        }
      }
    }
    if (current || paragraphs.length === 1) {
      result.push(current);
    }
  }
  return result;
}

export function drawAnnotationsOnContext(
  ctx: CanvasRenderingContext2D,
  annotations: AnnotationItem[],
  width: number,
  height: number,
  options?: { skipText?: boolean },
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
    } else if (item.kind === 'text' && !options?.skipText && item.text.trim()) {
      ctx.save();
      ctx.fillStyle = item.color;
      const fontPx = Math.max(12, Math.round(item.fontSize * baseScale));
      const lineHeight = Math.round(fontPx * 1.25);
      ctx.font = `600 ${fontPx}px sans-serif`;
      ctx.textBaseline = 'top';
      const startX = item.x * width;
      const startY = item.y * height;
      const maxTextWidth = Math.max(32, width * 0.98 - startX);
      const lines = wrapCanvasLines(ctx, item.text, maxTextWidth);
      for (let li = 0; li < lines.length; li++) {
        ctx.fillText(lines[li], startX, startY + li * lineHeight);
      }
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

export async function renderSourcePreview(
  page: ScanPage,
  canvas: HTMLCanvasElement,
  rotation: Rotation = 0,
  maxDim = 1400,
): Promise<void> {
  const decoded = await getDecodedSource(page);
  const scale = Math.min(1, maxDim / Math.max(decoded.width, decoded.height));
  const baseW = Math.max(1, Math.round(decoded.width * scale));
  const baseH = Math.max(1, Math.round(decoded.height * scale));
  const swap = rotation === 90 || rotation === 270;
  canvas.width = swap ? baseH : baseW;
  canvas.height = swap ? baseW : baseH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  if (rotation === 90) {
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
  } else if (rotation === 180) {
    ctx.translate(canvas.width, canvas.height);
    ctx.rotate(Math.PI);
  } else if (rotation === 270) {
    ctx.translate(0, canvas.height);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(decoded.img, 0, 0, baseW, baseH);
  ctx.restore();
}

export async function renderProcessedPage(
  page: ScanPage,
  canvas: HTMLCanvasElement,
  options?: {
    maxDim?: number;
    compareOriginal?: boolean;
    skipAnnotations?: boolean;
    watermark?: WatermarkOptions;
  },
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
  if (!options?.skipAnnotations) {
    drawAnnotationsOnContext(ctx, page.annotations, rotated.width, rotated.height);
  }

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

export async function generatePageThumbnail(page: ScanPage, maxDim = 180): Promise<string> {
  const canvas = document.createElement('canvas');
  try {
    await renderProcessedPage(page, canvas, { maxDim });
    return canvas.toDataURL('image/jpeg', 0.72);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function generateFilterPreviews(page: ScanPage, maxDim = 96): Promise<Map<FilterPreset, string>> {
  const results = new Map<FilterPreset, string>();
  const decoded = await getDecodedSource(page);
  // Warp and rotate once at preview size, then style each filter locally without redundant IPC.
  const base = await processPageAccelerated(
    decoded.data,
    decoded.width,
    decoded.height,
    page.corners,
    maxDim,
    'original',
    DEFAULT_ADJUSTMENTS,
    page.rotation,
  );
  const canvas = document.createElement('canvas');
  canvas.width = base.width;
  canvas.height = base.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return results;
    for (const meta of FILTER_META) {
      const styled =
        meta.id === 'original'
          ? base.data
          : applyFilterPipeline(base.data, base.width, base.height, meta.id, DEFAULT_ADJUSTMENTS);
      ctx.putImageData(
        new ImageData(new Uint8ClampedArray(styled), base.width, base.height),
        0,
        0,
      );
      results.set(meta.id, canvas.toDataURL('image/jpeg', 0.7));
    }
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
  return results;
}

async function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, mime, quality);
  });
  if (blob && blob.size > 0) return blob;
  const dataUrl = canvas.toDataURL(mime, quality);
  const bytes = dataUrlToUint8Array(dataUrl);
  return new Blob([new Uint8Array(bytes)], { type: mime });
}

export async function renderPageForPdfExport(
  page: ScanPage,
  pdfOptions: PdfExportOptions,
): Promise<RenderedPdfPage> {
  const canvas = document.createElement('canvas');
  try {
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
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function renderPageToImageBlob(
  page: ScanPage,
  format: ImageExportFormat,
  options: {
    maxDim?: number;
    quality: number;
    watermark?: WatermarkOptions;
  },
): Promise<{ blob: Blob; bytes: Uint8Array; width: number; height: number }> {
  const canvas = document.createElement('canvas');
  try {
    const dims = await renderProcessedPage(page, canvas, {
      maxDim: options.maxDim ?? 1800,
      watermark: options.watermark,
    });
    const mime = getFormatMime(format);
    const qualityArg = format === 'png' ? undefined : options.quality;
    const blob = await canvasToBlob(canvas, mime, qualityArg);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return {
      blob,
      bytes,
      width: dims.width,
      height: dims.height,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function renderPagesToLongImageBlob(
  pages: ReadonlyArray<ScanPage>,
  format: ImageExportFormat,
  options: {
    quality: number;
    gapPx?: number;
    watermark?: WatermarkOptions;
  },
): Promise<Blob> {
  if (pages.length === 0) {
    throw new Error('No pages to stitch.');
  }

  const perPageMaxDim = pages.length > 6 ? 1200 : 1600;
  const gapPx = options.gapPx ?? 16;
  const rendered: Array<{ canvas: HTMLCanvasElement; width: number; height: number }> = [];

  try {
    for (const page of pages) {
      const c = document.createElement('canvas');
      rendered.push({ canvas: c, width: 0, height: 0 });
      const dims = await renderProcessedPage(page, c, {
        maxDim: perPageMaxDim,
        watermark: options.watermark,
      });
      rendered[rendered.length - 1].width = dims.width;
      rendered[rendered.length - 1].height = dims.height;
    }

    const baseWidth = Math.min(1600, Math.max(...rendered.map((item) => item.width)));
    const scaledHeights = rendered.map((item) =>
      Math.max(1, Math.round(item.height * (baseWidth / Math.max(1, item.width)))),
    );
    const rawTotalHeight =
      scaledHeights.reduce((acc, h) => acc + h, 0) + gapPx * Math.max(0, rendered.length - 1);

    const MAX_LONG_HEIGHT = 12000;
    const scaleDown = rawTotalHeight > MAX_LONG_HEIGHT ? MAX_LONG_HEIGHT / rawTotalHeight : 1;
    const outWidth = Math.max(1, Math.round(baseWidth * scaleDown));
    const finalGap = Math.max(2, Math.round(gapPx * scaleDown));
    const finalHeights = scaledHeights.map((h) => Math.max(1, Math.round(h * scaleDown)));
    const outHeight =
      finalHeights.reduce((acc, h) => acc + h, 0) + finalGap * Math.max(0, rendered.length - 1);

    const sheet = document.createElement('canvas');
    sheet.width = outWidth;
    sheet.height = outHeight;
    try {
      const ctx = sheet.getContext('2d');
      if (!ctx) throw new Error('2D canvas is unavailable.');

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, outWidth, outHeight);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      let y = 0;
      for (let i = 0; i < rendered.length; i++) {
        const item = rendered[i];
        const drawH = finalHeights[i];
        ctx.drawImage(item.canvas, 0, y, outWidth, drawH);
        y += drawH;
        if (i < rendered.length - 1) {
          ctx.fillStyle = '#E6D9C2';
          ctx.fillRect(0, y, outWidth, finalGap);
          y += finalGap;
        }
      }

      const mime = getFormatMime(format);
      const qualityArg = format === 'png' ? undefined : options.quality;
      return await canvasToBlob(sheet, mime, qualityArg);
    } finally {
      sheet.width = 0;
      sheet.height = 0;
    }
  } finally {
    for (const item of rendered) {
      item.canvas.width = 0;
      item.canvas.height = 0;
    }
  }
}
