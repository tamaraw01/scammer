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

  it('accurately detects corners via Rust WASM across clutter, shadow, inner box, perspective, and dark card', async () => {
    const w = 320;
    const h = 420;
    const makeCanvas = (rgb: [number, number, number]): Uint8ClampedArray => {
      const out = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < out.length; i += 4) {
        out[i] = rgb[0];
        out[i + 1] = rgb[1];
        out[i + 2] = rgb[2];
        out[i + 3] = 255;
      }
      return out;
    };
    const fillQuad = (rgba: Uint8ClampedArray, q: Quad, rgb: [number, number, number]) => {
      const qpx: Array<[number, number]> = q.map((p) => [p.x * (w - 1), p.y * (h - 1)]);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let inside = true;
          for (let i = 0; i < 4; i++) {
            const a = qpx[i];
            const b = qpx[(i + 1) % 4];
            if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) {
              inside = false;
              break;
            }
          }
          if (inside) {
            const idx = (y * w + x) * 4;
            rgba[idx] = rgb[0];
            rgba[idx + 1] = rgb[1];
            rgba[idx + 2] = rgb[2];
          }
        }
      }
    };
    const fillRect = (rgba: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
      for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
        for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = rgb[0];
          rgba[idx + 1] = rgb[1];
          rgba[idx + 2] = rgb[2];
        }
      }
    };
    const verify = async (label: string, rgba: Uint8ClampedArray, expected: Quad, tol: number) => {
      const t0 = performance.now();
      const res = await detectDocumentCornersAccelerated(rgba, w, h);
      const ms = performance.now() - t0;
      expect(res.confidence, label).toBe('detected');
      const maxErr = Math.max(...[0, 1, 2, 3].map((i) => Math.hypot(res.corners[i].x - expected[i].x, res.corners[i].y - expected[i].y)));
      expect(maxErr, `${label} max corner error ${maxErr.toFixed(4)}`).toBeLessThan(tol);
      return ms;
    };

    const qClutter: Quad = [
      { x: 0.16, y: 0.16 },
      { x: 0.84, y: 0.16 },
      { x: 0.84, y: 0.86 },
      { x: 0.16, y: 0.86 },
    ];
    const clutter = makeCanvas([58, 46, 38]);
    fillRect(clutter, 0, 0, w, 24, [195, 198, 202]);
    fillRect(clutter, 14, 35, 42, 340, [25, 120, 210]);
    fillRect(clutter, 282, 330, 314, 405, [252, 232, 96]);
    fillQuad(clutter, qClutter, [246, 244, 240]);
    const msClutter = await verify('wasm_clutter', clutter, qClutter, 0.03);

    const qShadow: Quad = [
      { x: 0.16, y: 0.13 },
      { x: 0.84, y: 0.13 },
      { x: 0.84, y: 0.87 },
      { x: 0.16, y: 0.87 },
    ];
    const shadow = makeCanvas([51, 44, 38]);
    fillQuad(shadow, qShadow, [250, 248, 242]);
    for (let y = 0; y < h; y++) {
      for (let x = w / 2; x < w; x++) {
        const idx = (y * w + x) * 4;
        shadow[idx] = Math.floor(shadow[idx] * 0.44);
        shadow[idx + 1] = Math.floor(shadow[idx + 1] * 0.44);
        shadow[idx + 2] = Math.floor(shadow[idx + 2] * 0.46);
      }
    }
    const msShadow = await verify('wasm_shadow', shadow, qShadow, 0.03);

    const qBox: Quad = [
      { x: 0.12, y: 0.1 },
      { x: 0.88, y: 0.1 },
      { x: 0.88, y: 0.9 },
      { x: 0.12, y: 0.9 },
    ];
    const boxImg = makeCanvas([34, 30, 28]);
    fillQuad(boxImg, qBox, [246, 245, 242]);
    fillRect(boxImg, 56, 70, 264, 345, [22, 22, 24]);
    fillRect(boxImg, 62, 76, 258, 339, [246, 245, 242]);
    fillRect(boxImg, 62, 76, 258, 108, [28, 36, 48]);
    await verify('wasm_inner_box', boxImg, qBox, 0.025);

    const qPersp: Quad = [
      { x: 0.24, y: 0.16 },
      { x: 0.76, y: 0.16 },
      { x: 0.89, y: 0.86 },
      { x: 0.11, y: 0.86 },
    ];
    const persp = makeCanvas([42, 36, 30]);
    fillQuad(persp, qPersp, [244, 242, 236]);
    await verify('wasm_perspective', persp, qPersp, 0.025);

    const qDark: Quad = [
      { x: 0.18, y: 0.25 },
      { x: 0.82, y: 0.25 },
      { x: 0.82, y: 0.72 },
      { x: 0.18, y: 0.72 },
    ];
    const darkCard = makeCanvas([235, 235, 232]);
    fillQuad(darkCard, qDark, [28, 42, 72]);
    for (let row = 130; row < 275; row += 18) fillRect(darkCard, 80, row, 220, row + 5, [238, 242, 248]);
    await verify('wasm_dark_card', darkCard, qDark, 0.03);

    // Full-bleed white invoice pages (with text and tinted table) & 1-edge clipped doc via Rust WASM
    const fullFrame: Quad = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
    const drawTextLines = (rgba: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, lines: number, seed: number) => {
      let s = seed;
      for (let i = 0; i < lines; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const frac = 0.55 + 0.45 * (s / 4294967296);
        const y = y0 + (y1 - y0) * (i / Math.max(1, lines - 1));
        fillRect(rgba, Math.floor(x0), Math.floor(y), Math.ceil(x0 + (x1 - x0) * frac), Math.ceil(y + 4), [30, 34, 38]);
      }
    };
    const page2 = makeCanvas([255, 255, 255]);
    fillRect(page2, 0, 0, w, 2, [20, 20, 20]);
    drawTextLines(page2, w * 0.055, h * 0.043, w * 0.92, h * 0.64, 34, 7);
    fillRect(page2, Math.floor(w * 0.84), Math.floor(h * 0.945), Math.ceil(w * 0.93), Math.ceil(h * 0.96), [40, 40, 40]);
    await verify('wasm_fullbleed_page2', page2, fullFrame, 0.015);

    const page1 = makeCanvas([255, 255, 255]);
    fillRect(page1, Math.floor(w * 0.82), Math.floor(h * 0.04), Math.ceil(w * 0.92), Math.ceil(h * 0.1), [110, 60, 175]);
    drawTextLines(page1, w * 0.06, h * 0.06, w * 0.55, h * 0.24, 8, 11);
    const tx0 = Math.floor(w * 0.06);
    const ty0 = Math.floor(h * 0.28);
    const tx1 = Math.ceil(w * 0.94);
    const ty1 = Math.ceil(h * 0.62);
    fillRect(page1, tx0, ty0, tx1, ty1, [240, 242, 246]);
    fillRect(page1, tx0, ty0, tx1, ty0 + 3, [110, 115, 125]);
    fillRect(page1, tx0, ty1 - 3, tx1, ty1, [110, 115, 125]);
    fillRect(page1, tx0, ty0, tx0 + 3, ty1, [110, 115, 125]);
    fillRect(page1, tx1 - 3, ty0, tx1, ty1, [110, 115, 125]);
    drawTextLines(page1, w * 0.09, h * 0.32, w * 0.9, h * 0.58, 9, 13);
    drawTextLines(page1, w * 0.06, h * 0.68, w * 0.7, h * 0.88, 5, 17);
    await verify('wasm_fullbleed_page1_table', page1, fullFrame, 0.015);

    const qClipped: Quad = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 1 },
      { x: 0.1, y: 1 },
    ];
    const clipped = makeCanvas([60, 52, 44]);
    fillQuad(clipped, qClipped, [248, 246, 240]);
    drawTextLines(clipped, w * 0.16, h * 0.16, w * 0.84, h * 0.92, 20, 31);
    await verify('wasm_1_edge_clipped', clipped, qClipped, 0.03);

    console.log(`Measured 320x420 WASM corner detection latency -> clutter: ${msClutter.toFixed(1)} ms, shadow: ${msShadow.toFixed(1)} ms`);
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
