import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { generateThumbnailFromCanvas } from './canvasPipeline';
import { createInsetQuad } from './geometry';
import { encodeSourceJpeg, type DecodedPageInput } from './storage';

GlobalWorkerOptions.workerSrc = workerUrl;
const assets = new URL(import.meta.env.DEV ? 'node_modules/pdfjs-dist/' : 'pdfjs/', document.baseURI).href;

export async function decodePdf(file: File, progress: (n: number, total: number) => void): Promise<DecodedPageInput[]> {
  const task = getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    cMapUrl: `${assets}cmaps/`,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
    iccUrl: `${assets}iccs/`,
    stopAtErrors: true,
  });
  const pages: DecodedPageInput[] = [];
  const canvas = document.createElement('canvas');
  try {
    const pdf = await task.promise;
    for (let n = 1; n <= pdf.numPages; n++) {
      progress(n, pdf.numPages);
      const page = await pdf.getPage(n);
      try {
        const size = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: 1800 / Math.max(size.width, size.height) });
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        if (!canvas.width || !canvas.height) throw new Error('Invalid page size');
        await page.render({ canvas, viewport, background: '#fff' }).promise;
        pages.push({
          name: `${file.name.replace(/\.pdf$/i, '')} (${n})`,
          source: await encodeSourceJpeg(canvas),
          thumbnailDataUrl: generateThumbnailFromCanvas(canvas),
          sourceWidth: canvas.width,
          sourceHeight: canvas.height,
          corners: createInsetQuad(0),
          detectionConfidence: 'detected',
          cropSource: 'auto',
          recommendedPreset: 'original',
        });
      } finally {
        canvas.width = canvas.height = 0;
        page.cleanup();
      }
    }
    return pages;
  } catch (err) {
    if (err instanceof Error && err.name === 'PasswordException') {
      throw new Error(`"${file.name}" needs a password. Choose an unlocked PDF.`);
    }
    throw new Error(`Could not read "${file.name}". Try another PDF.`);
  } finally {
    await task.destroy();
  }
}
