import { beforeAll, describe, expect, it } from 'vitest';
import {
  detectDocumentCornersAccelerated,
  exportPagesToPdfAccelerated,
  getActiveEngineKind,
  initRustEngine,
  processPageAccelerated,
} from '../src/rustEngine';
import { applyFilterPipeline } from '../src/filters';
import { computeOutputDimensions, createInsetQuad, detectDocumentCorners, warpPerspective } from '../src/geometry';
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

  it('keeps all four paper edges when dense lines compete with a soft shadow', async () => {
    const w = 192, h = 256;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const paper = x >= 18 && x < 174 && y >= 20 && y < 236;
        const ink = x >= 34 && x < 158 && y > 45 && y < 215 && y % 8 < 2 && x % 12 < 10;
        const light = 1 - 0.25 * Math.min(1, Math.max(0, (x - 80) / 20));
        const v = (ink ? 65 : paper ? 240 : 205) * light;
        src.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
    for (const detect of [detectDocumentCorners, detectDocumentCornersAccelerated]) {
      const result = await detect(src, w, h);
      expect(result.confidence).toBe('detected');
      result.corners.forEach(({ x, y }, i) => {
        expect(Math.abs(x * (w - 1) - [18, 173, 173, 18][i])).toBeLessThan(3);
        expect(Math.abs(y * (h - 1) - [20, 20, 235, 235][i])).toBeLessThan(3);
      });
    }
  });

  it('evens out identical ink strokes across a shadow without bleaching their centers', async () => {
    const w = 256, h = 256;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const shade = Math.min(1, Math.max(0, (x - 92) / 64));
        const ink = y % 12 >= 4 && y % 12 < 8 && x % 12 < 8;
        const v = ink ? 100 - 35 * shade : 240 - 48 * shade;
        src.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
    for (const preset of ['smart_hd', 'deshadow'] as const) {
      const ts = applyFilterPipeline(src, w, h, preset, DEFAULT_ADJUSTMENTS);
      const wasm = await processPageAccelerated(src, w, h, createInsetQuad(0), w, preset, DEFAULT_ADJUSTMENTS, 0);
      for (const result of [ts, wasm.data]) {
        const sample = (x: number, y: number) => result[(y * w + x) * 4];
        const reference = sample(51, 126);
        expect(reference).toBeLessThan(120);
        for (const x of [51, 123, 195]) {
          expect(sample(x, 121)).toBeGreaterThan(245);
          expect(Math.abs(sample(x, 126) - reference)).toBeLessThan(7);
        }
      }
    }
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

    // 3 real-world smartphone photo scenarios (3-side clipped + top bright bezel + diagonal phone shadow + wood desk + all-4 perspective)
    const applyPhoneShadowAndDecor = (
      rgba: Uint8ClampedArray,
      cw: number,
      ch: number,
      poly: Quad,
      paperRgb: [number, number, number],
      shadowRgb: [number, number, number],
    ) => {
      const fw = cw - 1;
      const fh = ch - 1;
      const polyPx: Array<[number, number]> = poly.map((p) => [p.x * fw, p.y * fh]);
      for (let y = 0; y < ch; y++) {
        const yn = y / fh;
        for (let x = 0; x < cw; x++) {
          const xn = x / fw;
          let inside = true;
          for (let i = 0; i < 4; i++) {
            const a = polyPx[i];
            const b = polyPx[(i + 1) % 4];
            if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) {
              inside = false;
              break;
            }
          }
          if (!inside) continue;
          const inShadow = (xn >= 0.36 && yn >= 0.34 && 0.72 * xn + 0.56 * yn >= 0.58) || (yn >= 0.78 && 0.5 * xn + yn >= 0.88);
          const col = inShadow ? shadowRgb : paperRgb;
          const idx = (y * cw + x) * 4;
          rgba[idx] = col[0];
          rgba[idx + 1] = col[1];
          rgba[idx + 2] = col[2];
        }
      }
      fillRect(rgba, Math.floor(fw * 0.71), Math.floor(fh * 0.33), Math.floor(fw * 0.9), Math.floor(fh * 0.47), [138, 34, 40]);
      drawTextLines(rgba, fw * 0.14, fh * 0.27, fw * 0.65, fh * 0.44, 6, 51);
      drawTextLines(rgba, fw * 0.11, fh * 0.5, fw * 0.92, fh * 0.74, 8, 59);
    };

    const clippedPoly: Quad = [
      { x: 0.06, y: 0.19 },
      { x: 0.935, y: 0.2 },
      { x: 1.171, y: 1 },
      { x: -0.171, y: 1 },
    ];
    const clippedExpected: Quad = [
      { x: 0.06, y: 0.19 },
      { x: 0.935, y: 0.2 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];

    const phoneS1 = makeCanvas([15, 17, 19]);
    fillRect(phoneS1, 0, 0, w, Math.floor(h * 0.088), [190, 200, 226]);
    fillRect(phoneS1, 0, Math.floor(h * 0.082), w, Math.floor(h * 0.095), [140, 150, 175]);
    applyPhoneShadowAndDecor(phoneS1, w, h, clippedPoly, [206, 214, 216], [98, 114, 118]);
    await verify('wasm_phone_3side_clipped_shadow_bezel', phoneS1, clippedExpected, 0.06);

    const phoneS2 = makeCanvas([138, 102, 70]);
    applyPhoneShadowAndDecor(phoneS2, w, h, clippedPoly, [212, 218, 216], [108, 118, 120]);
    await verify('wasm_phone_3side_clipped_wood_desk', phoneS2, clippedExpected, 0.06);

    const all4Expected: Quad = [
      { x: 0.12, y: 0.22 },
      { x: 0.86, y: 0.2 },
      { x: 0.94, y: 0.9 },
      { x: 0.06, y: 0.92 },
    ];
    const phoneS3 = makeCanvas([15, 17, 19]);
    fillRect(phoneS3, 0, 0, w, Math.floor(h * 0.08), [185, 195, 225]);
    applyPhoneShadowAndDecor(phoneS3, w, h, all4Expected, [208, 214, 216], [106, 118, 122]);
    await verify('wasm_phone_perspective_all4_shadow_bezel', phoneS3, all4Expected, 0.05);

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

  it('rectifies steep low-angle and side-angle shots to true physical aspect ratio with WASM/TS parity', async () => {
    const w = 360;
    const h = 480;
    const projectQuad = (pitchDeg: number, yawDeg: number): Quad => {
      const hw = 0.7071 * 0.5;
      const hh = 0.5;
      const pts3d = [
        [-hw, -hh, 0],
        [hw, -hh, 0],
        [hw, hh, 0],
        [-hw, hh, 0],
      ];
      const p = (pitchDeg * Math.PI) / 180;
      const y = (yawDeg * Math.PI) / 180;
      const [sp, cp] = [Math.sin(p), Math.cos(p)];
      const [sy, cy] = [Math.sin(y), Math.cos(y)];
      const f = 0.85 * Math.max(w, h);
      return pts3d.map(([x, y0, z]) => {
        const y1 = y0 * cp - z * sp;
        const z1 = y0 * sp + z * cp;
        const x2 = x * cy + z1 * sy;
        const z2 = -x * sy + z1 * cy + 2.3;
        return { x: ((f * x2) / z2 + w * 0.5) / w, y: ((f * y1) / z2 + h * 0.5) / h };
      }) as Quad;
    };

    for (const [label, pitch, yaw] of [
      ['wasm_low_angle_48deg', 48, 0],
      ['wasm_side_angle_44deg', 0, 44],
    ] as const) {
      const expected = projectQuad(pitch, yaw);
      const img = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        img[i * 4] = 34;
        img[i * 4 + 1] = 30;
        img[i * 4 + 2] = 26;
        img[i * 4 + 3] = 255;
      }
      const fw = w - 1;
      const fh = h - 1;
      const qpx = expected.map((pt) => [pt.x * fw, pt.y * fh] as [number, number]);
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
            img[idx] = 244;
            img[idx + 1] = 242;
            img[idx + 2] = 238;
          }
        }
      }

      const detected = await detectDocumentCornersAccelerated(img, w, h);
      expect(detected.confidence, label).toBe('detected');
      const maxErr = Math.max(
        ...[0, 1, 2, 3].map((i) => Math.hypot(detected.corners[i].x - expected[i].x, detected.corners[i].y - expected[i].y)),
      );
      expect(maxErr, `${label} err=${maxErr.toFixed(4)}`).toBeLessThan(0.045);

      const wasmRes = await processPageAccelerated(
        img,
        w,
        h,
        detected.corners,
        1200,
        'smart_hd',
        DEFAULT_ADJUSTMENTS,
        0,
      );
      const tsDims = computeOutputDimensions(w, h, detected.corners, 1200);
      expect(wasmRes.width, label).toBe(tsDims.width);
      expect(wasmRes.height, label).toBe(tsDims.height);
      const ar = wasmRes.width / wasmRes.height;
      expect(ar, `${label} rectified AR=${ar.toFixed(3)}`).toBeGreaterThan(0.64);
      expect(ar, `${label} rectified AR=${ar.toFixed(3)}`).toBeLessThan(0.78);
    }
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

  it('maintains WASM/TS parity on shadowed portrait preservation and neutral black ink', async () => {
    const w = 160;
    const h = 200;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        let r = 206;
        let g = 222;
        let b = 212;
        if (x >= 108 && x < 148 && y >= 22 && y < 60) {
          if (x >= 120 && x < 136 && y >= 32 && y < 54) {
            r = 96;
            g = 76;
            b = 67;
          } else {
            r = 122;
            g = 52;
            b = 48;
          }
        } else if (x >= 108 && x < 148 && y >= 60 && y < 84) {
          r = 94;
          g = 144;
          b = 145;
        } else if (y >= 108 && y < 112 && x >= 86 && x < 126) {
          r = 16;
          g = 62;
          b = 62;
        } else if (x >= 118 && y >= 166) {
          r = 58;
          g = 118;
          b = 119;
        } else if (x >= 68) {
          r = 108;
          g = 158;
          b = 158;
        }
        src[idx] = r;
        src[idx + 1] = g;
        src[idx + 2] = b;
        src[idx + 3] = 255;
      }
    }

    const fullQuad: Quad = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
    const wasmOut = await processPageAccelerated(src, w, h, fullQuad, 512, 'smart_hd', DEFAULT_ADJUSTMENTS, 0);
    const tsOut = applyFilterPipeline(src, w, h, 'smart_hd', DEFAULT_ADJUSTMENTS);

    const checkSamples = [
      (182 * w + 138) * 4, // deep cyan shadow corner
      (110 * w + 106) * 4, // neutral black ink in cyan shadow
      (42 * w + 128) * 4, // portrait face
      (72 * w + 128) * 4, // portrait light-blue shirt
    ];
    for (const off of checkSamples) {
      for (let ch = 0; ch < 3; ch++) {
        expect(Math.abs(wasmOut.data[off + ch] - tsOut[off + ch])).toBeLessThanOrEqual(4);
      }
    }
    const ink = checkSamples[1];
    expect(wasmOut.data[ink]).toBeLessThan(65);
    expect(Math.abs(wasmOut.data[ink] - wasmOut.data[ink + 2])).toBeLessThanOrEqual(6);
    const shirt = checkSamples[3];
    expect(wasmOut.data[shirt]).toBeLessThan(240);
    expect(wasmOut.data[shirt + 2]).toBeGreaterThan(wasmOut.data[shirt]);
  });
});
