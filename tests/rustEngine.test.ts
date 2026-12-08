import { beforeAll, describe, expect, it } from 'vitest';
import {
  detectDocumentCornersAccelerated,
  exportPagesToPdfAccelerated,
  getActiveEngineKind,
  initRustEngine,
  processPageAccelerated,
} from '../src/rustEngine';
import { applyFilterPipeline } from '../src/filters';
import { computeOutputDimensions, warpPerspective } from '../src/geometry';
import { DEFAULT_ADJUSTMENTS, DEFAULT_PDF_OPTIONS, type Quad } from '../src/types';

function makeDocumentRgba(w: number, h: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inDoc = x >= w * 0.16 && x <= w * 0.84 && y >= h * 0.14 && y <= h * 0.86;
      const onText = inDoc && y > h * 0.3 && y < h * 0.34 && x > w * 0.25 && x < w * 0.72;
      if (onText) {
        data[idx] = 24;
        data[idx + 1] = 24;
        data[idx + 2] = 24;
      } else if (inDoc) {
        data[idx] = 244;
        data[idx + 1] = 240;
        data[idx + 2] = 232;
      } else {
        data[idx] = 36;
        data[idx + 1] = 30;
        data[idx + 2] = 26;
      }
      data[idx + 3] = 255;
    }
  }
  return data;
}

describe('rustEngine (compiled scammer_wasm.wasm)', () => {
  beforeAll(async () => {
    const kind = await initRustEngine();
    expect(kind).toBe('rust-wasm');
    expect(getActiveEngineKind()).toBe('rust-wasm');
  });

  it('detects document corners via Rust WASM binary', async () => {
    const doc = makeDocumentRgba(240, 320);
    const res = await detectDocumentCornersAccelerated(doc, 240, 320);
    expect(res.confidence).toBe('detected');
    expect(res.corners[0].x).toBeGreaterThan(0.1);
    expect(res.corners[0].x).toBeLessThan(0.24);
    expect(res.corners[2].x).toBeGreaterThan(0.76);
  });

  it('processes warped presets and 90-degree rotation via Rust WASM', async () => {
    const w = 120;
    const h = 160;
    const doc = makeDocumentRgba(w, h);
    const quad: Quad = [
      { x: 0.18, y: 0.16 },
      { x: 0.82, y: 0.16 },
      { x: 0.82, y: 0.84 },
      { x: 0.18, y: 0.84 },
    ];

    const bwRes = await processPageAccelerated(doc, w, h, quad, 512, 'bw', DEFAULT_ADJUSTMENTS, 90);
    expect(bwRes.width).toBeGreaterThan(64);
    expect(bwRes.height).toBeLessThan(bwRes.width);
    for (let i = 0; i < bwRes.data.length; i += 4) {
      expect(bwRes.data[i] === 0 || bwRes.data[i] === 255).toBe(true);
      expect(bwRes.data[i]).toBe(bwRes.data[i + 1]);
      expect(bwRes.data[i + 1]).toBe(bwRes.data[i + 2]);
    }

    const grayRes = await processPageAccelerated(doc, w, h, quad, 512, 'grayscale', DEFAULT_ADJUSTMENTS, 0);
    for (let i = 0; i < grayRes.data.length; i += 4) {
      expect(grayRes.data[i]).toBe(grayRes.data[i + 1]);
      expect(grayRes.data[i + 1]).toBe(grayRes.data[i + 2]);
    }

    const hdRes = await processPageAccelerated(doc, w, h, quad, 512, 'smart_hd', DEFAULT_ADJUSTMENTS, 0);
    const deshadowRes = await processPageAccelerated(doc, w, h, quad, 512, 'deshadow', DEFAULT_ADJUSTMENTS, 0);
    expect(hdRes.data.length).toBe(deshadowRes.data.length);
  });

  it('builds valid multi-page %PDF-1.4 binary via Rust WASM', async () => {
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const pdf = await exportPagesToPdfAccelerated(
      [
        { jpegBytes: fakeJpeg, pixelWidth: 800, pixelHeight: 1120 },
        { jpegBytes: fakeJpeg, pixelWidth: 1120, pixelHeight: 800 },
      ],
      {
        ...DEFAULT_PDF_OPTIONS,
        pageSize: 'a4',
        orientation: 'auto',
        marginPt: 18,
      },
    );
    const text = new TextDecoder('latin1').decode(pdf);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Count 2');
    expect(text).toContain('/MediaBox [0 0 595 842]');
    expect(text).toContain('/MediaBox [0 0 842 595]');

    for (let id = 1; id <= 8; id++) {
      const marker = new TextEncoder().encode(`${id} 0 obj`);
      let pos = -1;
      for (let i = 0; i <= pdf.length - marker.length; i++) {
        let match = true;
        for (let j = 0; j < marker.length; j++) {
          if (pdf[i + j] !== marker[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          pos = i;
          break;
        }
      }
      expect(pos).toBeGreaterThan(0);
      expect(text).toContain(`${String(pos).padStart(10, '0')} 00000 n `);
    }

    const f4Pdf = await exportPagesToPdfAccelerated(
      [{ jpegBytes: fakeJpeg, pixelWidth: 800, pixelHeight: 1200 }],
      { ...DEFAULT_PDF_OPTIONS, pageSize: 'f4', orientation: 'portrait', marginPt: 0 },
    );
    const f4Text = new TextDecoder('latin1').decode(f4Pdf);
    expect(f4Text).toContain('/MediaBox [0 0 610 935]');

    const legalPdf = await exportPagesToPdfAccelerated(
      [{ jpegBytes: fakeJpeg, pixelWidth: 800, pixelHeight: 1200 }],
      { ...DEFAULT_PDF_OPTIONS, pageSize: 'legal', orientation: 'landscape', marginPt: 72 },
    );
    const legalText = new TextDecoder('latin1').decode(legalPdf);
    expect(legalText).toContain('/MediaBox [0 0 1008 612]');
  });

  it('measures 1000x1400 Smart HD pipeline timing (WASM vs TS)', async () => {
    const w = 1000;
    const h = 1400;
    const src = makeDocumentRgba(w, h);
    const quad: Quad = [
      { x: 0.16, y: 0.14 },
      { x: 0.84, y: 0.14 },
      { x: 0.84, y: 0.86 },
      { x: 0.16, y: 0.86 },
    ];

    const t0 = performance.now();
    const wasmOut = await processPageAccelerated(src, w, h, quad, 1200, 'smart_hd', DEFAULT_ADJUSTMENTS, 0);
    const wasmMs = performance.now() - t0;

    const t1 = performance.now();
    const dims = computeOutputDimensions(w, h, quad, 1200);
    const warped = warpPerspective(src, w, h, quad, dims.width, dims.height);
    const tsOut = applyFilterPipeline(warped, dims.width, dims.height, 'smart_hd', DEFAULT_ADJUSTMENTS);
    const tsMs = performance.now() - t1;

    expect(wasmOut.width).toBe(dims.width);
    expect(wasmOut.height).toBe(dims.height);
    expect(wasmOut.data.length).toBe(tsOut.length);
    console.log(`Measured 1000x1400 Smart HD latency -> WASM: ${wasmMs.toFixed(1)} ms, TS fallback: ${tsMs.toFixed(1)} ms`);
  });
});
