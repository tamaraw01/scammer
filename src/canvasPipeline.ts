import { getFormatMime } from './exportFormats';
import { DETECTION_MAX_DIM } from './geometry';
import {
  computeExportSheetLayout,
  dataUrlToUint8Array,
  type ExportSheetLayout,
  type RenderedPdfPage,
} from './pdfExporter';
import {
  clearEngineCaches,
  generateFilterPreviewsAccelerated,
  processPageAccelerated,
} from './rustEngine';
import {
  DEFAULT_ADJUSTMENTS,
  FILTER_META,
  type AnnotationItem,
  type ExportLayoutOptions,
  type FilterPreset,
  type ImageExportFormat,
  type PdfExportOptions,
  type ScanPage,
  type Rotation,
  type WatermarkOptions,
} from './types';

let nextSourceId = 0;

interface DecodedSourceCacheEntry {
  workerKey: string;
  width: number;
  height: number;
  data: Uint8ClampedArray;
  img: HTMLImageElement;
}

const imageCache = new Map<Blob, HTMLImageElement>();
const rgbaCache = new Map<Blob, DecodedSourceCacheEntry>();

function touchLru<K, V>(map: Map<K, V>, key: K, val: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= limit) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
    else break;
  }
  map.set(key, val);
}

/**
 * Decodes and caches only the HTMLImageElement so Crop previews avoid 12 MB getImageData CPU readbacks.
 */
export async function getDecodedSourceImage(page: ScanPage): Promise<{
  width: number;
  height: number;
  img: HTMLImageElement;
}> {
  const existing = imageCache.get(page.source);
  if (existing) {
    touchLru(imageCache, page.source, existing, 4);
    return { width: page.sourceWidth, height: page.sourceHeight, img: existing };
  }

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => {
      URL.revokeObjectURL(el.src);
      resolve(el);
    };
    el.onerror = () => {
      URL.revokeObjectURL(el.src);
      reject(new Error(`Failed to load source for page ${page.name}`));
    };
    el.src = URL.createObjectURL(page.source);
  });

  touchLru(imageCache, page.source, img, 4);
  return { width: page.sourceWidth, height: page.sourceHeight, img };
}

export async function extractDetectionSample(
  page: ScanPage,
  maxDim = DETECTION_MAX_DIM,
): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  const { img, width, height } = await getDecodedSourceImage(page);
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const detW = Math.max(16, Math.round(width * scale));
  const detH = Math.max(16, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = detW;
  canvas.height = detH;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is unavailable.');
    ctx.drawImage(img, 0, 0, detW, detH);
    const imageData = ctx.getImageData(0, 0, detW, detH);
    return { data: imageData.data, width: detW, height: detH };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function getDecodedSource(page: ScanPage): Promise<DecodedSourceCacheEntry> {
  const cached = rgbaCache.get(page.source);
  if (cached) {
    touchLru(rgbaCache, page.source, cached, 2);
    return cached;
  }

  const { img } = await getDecodedSourceImage(page);
  const offscreen = document.createElement('canvas');
  offscreen.width = page.sourceWidth;
  offscreen.height = page.sourceHeight;
  const ctx = offscreen.getContext('2d');
  if (!ctx) throw new Error('2D canvas is unavailable.');
  ctx.drawImage(img, 0, 0, page.sourceWidth, page.sourceHeight);
  const imageData = ctx.getImageData(0, 0, page.sourceWidth, page.sourceHeight);
  offscreen.width = 0;
  offscreen.height = 0;

  const entry: DecodedSourceCacheEntry = {
    workerKey: String(++nextSourceId),
    width: page.sourceWidth,
    height: page.sourceHeight,
    data: imageData.data,
    img,
  };
  touchLru(rgbaCache, page.source, entry, 2);
  return entry;
}

export function clearDecodedSourceCache(keepSources?: ReadonlySet<Blob>): void {
  if (!keepSources || keepSources.size === 0) {
    imageCache.clear();
    rgbaCache.clear();
    clearEngineCaches();
    return;
  }
  for (const key of imageCache.keys()) {
    if (!keepSources.has(key)) imageCache.delete(key);
  }
  for (const key of rgbaCache.keys()) {
    if (!keepSources.has(key)) rgbaCache.delete(key);
  }
  clearEngineCaches(new Set(Array.from(rgbaCache.values(), entry => entry.workerKey)));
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
  const decoded = await getDecodedSourceImage(page);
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
    decoded.workerKey,
  );

  canvas.width = rotated.width;
  canvas.height = rotated.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { width: rotated.width, height: rotated.height };

  const outImageData = new ImageData(rotated.data, rotated.width, rotated.height);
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

/**
 * Downscales an already-rendered stage canvas into a 180px sidebar/history thumbnail in < 1 ms.
 */
export function generateThumbnailFromCanvas(sourceCanvas: HTMLCanvasElement, maxDim = 180): string {
  if (sourceCanvas.width === 0 || sourceCanvas.height === 0) return '';
  const scale = Math.min(1, maxDim / Math.max(sourceCanvas.width, sourceCanvas.height));
  const outW = Math.max(1, Math.round(sourceCanvas.width * scale));
  const outH = Math.max(1, Math.round(sourceCanvas.height * scale));
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = outW;
  thumbCanvas.height = outH;
  try {
    const ctx = thumbCanvas.getContext('2d');
    if (!ctx) return '';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sourceCanvas, 0, 0, outW, outH);
    return thumbCanvas.toDataURL('image/jpeg', 0.72);
  } finally {
    thumbCanvas.width = 0;
    thumbCanvas.height = 0;
  }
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
  const accelerated = await generateFilterPreviewsAccelerated(
    decoded.data,
    decoded.width,
    decoded.height,
    page.corners,
    page.rotation,
    maxDim,
    decoded.workerKey,
  );
  const canvas = document.createElement('canvas');
  canvas.width = accelerated.width;
  canvas.height = accelerated.height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return results;
    for (const meta of FILTER_META) {
      const styled = accelerated.frames.get(meta.id);
      if (!styled) continue;
      ctx.putImageData(
        new ImageData(styled, accelerated.width, accelerated.height),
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

/**
 * Draws a rendered page canvas onto a white paper sheet matching PDF size, orientation, margin, and watermark rules.
 */
export function composePageOnSheetCanvas(
  contentCanvas: HTMLCanvasElement,
  targetCanvas: HTMLCanvasElement,
  layout: ExportLayoutOptions,
  targetMaxDim: number,
  watermark?: WatermarkOptions,
): ExportSheetLayout {
  const sheet = computeExportSheetLayout(
    contentCanvas.width,
    contentCanvas.height,
    layout,
    targetMaxDim,
  );
  targetCanvas.width = sheet.sheetWidthPx;
  targetCanvas.height = sheet.sheetHeightPx;
  const ctx = targetCanvas.getContext('2d');
  if (!ctx) return sheet;

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, sheet.sheetWidthPx, sheet.sheetHeightPx);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(contentCanvas, sheet.drawX, sheet.drawY, sheet.drawWidth, sheet.drawHeight);

  if (watermark?.watermarkEnabled) {
    ctx.save();
    ctx.translate(sheet.drawX, sheet.drawY);
    drawWatermarkOnContext(
      ctx,
      sheet.drawWidth,
      sheet.drawHeight,
      watermark.watermarkText,
      watermark.watermarkOpacity,
      watermark.watermarkTiled,
    );
    ctx.restore();
  }
  return sheet;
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
    const blob = await canvasToBlob(canvas, 'image/jpeg', pdfOptions.jpegQuality);
    const jpegBytes = new Uint8Array(await blob.arrayBuffer());
    return {
      jpegBytes,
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
    layout: ExportLayoutOptions;
    watermark?: WatermarkOptions;
  },
): Promise<{ blob: Blob; width: number; height: number }> {
  const maxDim = options.maxDim ?? 1800;
  const contentCanvas = document.createElement('canvas');
  const sheetCanvas = document.createElement('canvas');
  try {
    const contentDims = await renderProcessedPage(page, contentCanvas, { maxDim });
    const prelim = computeExportSheetLayout(
      contentDims.width,
      contentDims.height,
      options.layout,
      maxDim,
    );
    const mime = getFormatMime(format);
    const qualityArg = format === 'png' ? undefined : options.quality;

    if (
      prelim.isIdentity &&
      prelim.sheetWidthPx === contentDims.width &&
      prelim.sheetHeightPx === contentDims.height
    ) {
      if (options.watermark?.watermarkEnabled) {
        const ctx = contentCanvas.getContext('2d');
        if (ctx) {
          drawWatermarkOnContext(
            ctx,
            contentDims.width,
            contentDims.height,
            options.watermark.watermarkText,
            options.watermark.watermarkOpacity,
            options.watermark.watermarkTiled,
          );
        }
      }
      const blob = await canvasToBlob(contentCanvas, mime, qualityArg);
      return { blob, width: contentDims.width, height: contentDims.height };
    }

    const composed = composePageOnSheetCanvas(
      contentCanvas,
      sheetCanvas,
      options.layout,
      maxDim,
      options.watermark,
    );
    const blob = await canvasToBlob(sheetCanvas, mime, qualityArg);
    return {
      blob,
      width: composed.sheetWidthPx,
      height: composed.sheetHeightPx,
    };
  } finally {
    contentCanvas.width = 0;
    contentCanvas.height = 0;
    sheetCanvas.width = 0;
    sheetCanvas.height = 0;
  }
}

/**
 * Stitches pre-rendered content canvases onto configured paper sheets in one vertical preview canvas.
 */
export function renderStitchedPreviewCanvas(
  contentCanvases: ReadonlyArray<HTMLCanvasElement>,
  targetCanvas: HTMLCanvasElement,
  layout: ExportLayoutOptions,
  watermark?: WatermarkOptions,
  perPageMaxDim = 360,
): { width: number; height: number } {
  if (contentCanvases.length === 0) {
    targetCanvas.width = 0;
    targetCanvas.height = 0;
    return { width: 0, height: 0 };
  }

  const sheets: Array<{ canvas: HTMLCanvasElement; width: number; height: number }> = [];
  const gapPx = 8;
  try {
    for (const item of contentCanvases) {
      const sheetCanvas = document.createElement('canvas');
      const composed = composePageOnSheetCanvas(
        item,
        sheetCanvas,
        layout,
        perPageMaxDim,
        watermark,
      );
      sheets.push({
        canvas: sheetCanvas,
        width: composed.sheetWidthPx,
        height: composed.sheetHeightPx,
      });
    }

    const outWidth = Math.max(...sheets.map((s) => s.width));
    const scaledHeights = sheets.map((s) =>
      Math.max(1, Math.round(s.height * (outWidth / Math.max(1, s.width)))),
    );
    const outHeight =
      scaledHeights.reduce((acc, h) => acc + h, 0) + gapPx * Math.max(0, sheets.length - 1);

    targetCanvas.width = outWidth;
    targetCanvas.height = outHeight;
    const ctx = targetCanvas.getContext('2d');
    if (!ctx) return { width: outWidth, height: outHeight };

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outWidth, outHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    let y = 0;
    for (let i = 0; i < sheets.length; i++) {
      const drawH = scaledHeights[i];
      ctx.drawImage(sheets[i].canvas, 0, y, outWidth, drawH);
      y += drawH;
      if (i < sheets.length - 1) {
        ctx.fillStyle = '#E6D9C2';
        ctx.fillRect(0, y, outWidth, gapPx);
        y += gapPx;
      }
    }
    return { width: outWidth, height: outHeight };
  } finally {
    for (const s of sheets) {
      s.canvas.width = 0;
      s.canvas.height = 0;
    }
  }
}

export async function renderPagesToLongImageBlob(
  pages: ReadonlyArray<ScanPage>,
  format: ImageExportFormat,
  options: {
    quality: number;
    layout: ExportLayoutOptions;
    gapPx?: number;
    watermark?: WatermarkOptions;
  },
): Promise<{ blob: Blob; width: number; height: number }> {
  if (pages.length === 0) {
    throw new Error('No pages to stitch.');
  }

  const perPageMaxDim = pages.length > 6 ? 1200 : 1600;
  const gapPx = options.gapPx ?? 16;
  const rendered: Array<{ canvas: HTMLCanvasElement; width: number; height: number }> = [];

  try {
    for (const page of pages) {
      const contentCanvas = document.createElement('canvas');
      const sheetCanvas = document.createElement('canvas');
      rendered.push({ canvas: sheetCanvas, width: 0, height: 0 });
      try {
        await renderProcessedPage(page, contentCanvas, {
          maxDim: perPageMaxDim,
        });
        const composed = composePageOnSheetCanvas(
          contentCanvas,
          sheetCanvas,
          options.layout,
          perPageMaxDim,
          options.watermark,
        );
        rendered[rendered.length - 1].width = composed.sheetWidthPx;
        rendered[rendered.length - 1].height = composed.sheetHeightPx;
      } finally {
        contentCanvas.width = 0;
        contentCanvas.height = 0;
      }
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
      const blob = await canvasToBlob(sheet, mime, qualityArg);
      return { blob, width: outWidth, height: outHeight };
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
