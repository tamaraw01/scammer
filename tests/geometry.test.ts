import { describe, expect, it } from 'vitest';
import {
  computeOutputDimensions,
  createInsetQuad,
  detectDocumentCorners,
  orderCorners,
  solveHomography,
  splitBookSpreadQuads,
  translateQuadEdge,
  warpPerspective,
} from '../src/geometry';
import type { Quad } from '../src/types';

function makeSyntheticDocumentRgba(w: number, h: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inside = x >= w * 0.18 && x <= w * 0.82 && y >= h * 0.14 && y <= h * 0.86;
      const val = inside ? 245 : 32;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }
  return data;
}

describe('geometry', () => {
  it('orders arbitrarily shuffled points clockwise starting at top-left', () => {
    const ordered = orderCorners([
      { x: 0.85, y: 0.82 },
      { x: 0.15, y: 0.12 },
      { x: 0.18, y: 0.84 },
      { x: 0.88, y: 0.14 },
    ]);
    expect(ordered[0].x).toBeCloseTo(0.15, 4);
    expect(ordered[0].y).toBeCloseTo(0.12, 4);
    expect(ordered[1].x).toBeCloseTo(0.88, 4);
    expect(ordered[2].x).toBeCloseTo(0.85, 4);
    expect(ordered[3].x).toBeCloseTo(0.18, 4);
  });

  it('detects document edges on high-contrast background and falls back on flat image', () => {
    const doc = makeSyntheticDocumentRgba(240, 300);
    const detected = detectDocumentCorners(doc, 240, 300);
    expect(detected.confidence).toBe('detected');
    expect(detected.corners[0].x).toBeGreaterThan(0.12);
    expect(detected.corners[0].x).toBeLessThan(0.24);
    expect(detected.corners[2].x).toBeGreaterThan(0.76);

    const flat = new Uint8ClampedArray(120 * 120 * 4).fill(180);
    const fallback = detectDocumentCorners(flat, 120, 120);
    expect(fallback.confidence).toBe('fallback');
    expect(fallback.corners[0].x).toBeCloseTo(0, 4);
  });

  it('computes bounded rectified output dimensions', () => {
    const quad: Quad = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
    ];
    const dims = computeOutputDimensions(4000, 3000, quad, 1600);
    expect(dims.width).toBe(1600);
    expect(dims.height).toBe(1200);
  });

  it('warps selected quadrilateral cleanly with homography', () => {
    const srcW = 100;
    const srcH = 100;
    const src = new Uint8ClampedArray(srcW * srcH * 4);
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const idx = (y * srcW + x) * 4;
        const isDoc = x >= 25 && x <= 75 && y >= 20 && y <= 80;
        src[idx] = isDoc ? 230 : 20;
        src[idx + 1] = isDoc ? 230 : 20;
        src[idx + 2] = isDoc ? 230 : 20;
        src[idx + 3] = 255;
      }
    }

    const quad: Quad = [
      { x: 0.27, y: 0.22 },
      { x: 0.73, y: 0.22 },
      { x: 0.73, y: 0.78 },
      { x: 0.27, y: 0.78 },
    ];
    const H = solveHomography(
      [
        { x: 0, y: 0 },
        { x: 39, y: 0 },
        { x: 39, y: 49 },
        { x: 0, y: 49 },
      ],
      quad,
    );
    expect(H.length).toBe(9);

    const warped = warpPerspective(src, srcW, srcH, quad, 40, 50);
    const centerIdx = (25 * 40 + 20) * 4;
    expect(warped[centerIdx]).toBeGreaterThan(220);
  });

  it('splits a quad into visual left and right book pages across all 90-degree rotations', () => {
    const full: Quad = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
    ];
    const [left0, right0] = splitBookSpreadQuads(full, 0);
    expect(left0[1].x).toBeCloseTo(0.5, 5);
    expect(right0[0].x).toBeCloseTo(0.5, 5);
    expect(left0[2].x).toBeCloseTo(right0[3].x, 5);

    const [left90, right90] = splitBookSpreadQuads(full, 90);
    expect(left90[0].y).toBeCloseTo(0.5, 5);
    expect(left90[3].y).toBeCloseTo(0.9, 5);
    expect(right90[0].y).toBeCloseTo(0.1, 5);
    expect(right90[3].y).toBeCloseTo(0.5, 5);

    const [left180, right180] = splitBookSpreadQuads(full, 180);
    expect(left180[0].x).toBeCloseTo(0.5, 5);
    expect(left180[1].x).toBeCloseTo(0.9, 5);
    expect(right180[0].x).toBeCloseTo(0.1, 5);
    expect(right180[1].x).toBeCloseTo(0.5, 5);

    const [left270, right270] = splitBookSpreadQuads(full, 270);
    expect(left270[0].y).toBeCloseTo(0.1, 5);
    expect(left270[3].y).toBeCloseTo(0.5, 5);
    expect(right270[0].y).toBeCloseTo(0.5, 5);
    expect(right270[3].y).toBeCloseTo(0.9, 5);
  });

  it('translates rectangular crop edges without shifting opposite corners under non-square aspect ratios', () => {
    const rect: Quad = [
      { x: 0.15, y: 0.2 },
      { x: 0.85, y: 0.2 },
      { x: 0.85, y: 0.8 },
      { x: 0.15, y: 0.8 },
    ];

    const movedTop = translateQuadEdge(rect, 0, 0.08, 0.12, 0.75);
    expect(movedTop[0].x).toBeCloseTo(0.15, 5);
    expect(movedTop[1].x).toBeCloseTo(0.85, 5);
    expect(movedTop[0].y).toBeCloseTo(0.32, 5);
    expect(movedTop[1].y).toBeCloseTo(0.32, 5);
    expect(movedTop[2]).toEqual(rect[2]);
    expect(movedTop[3]).toEqual(rect[3]);

    const movedRight = translateQuadEdge(rect, 1, -0.1, 0.09, 0.75);
    expect(movedRight[1].x).toBeCloseTo(0.75, 5);
    expect(movedRight[2].x).toBeCloseTo(0.75, 5);
    expect(movedRight[1].y).toBeCloseTo(0.2, 5);
    expect(movedRight[2].y).toBeCloseTo(0.8, 5);
    expect(movedRight[0]).toEqual(rect[0]);
    expect(movedRight[3]).toEqual(rect[3]);

    const movedBottom = translateQuadEdge(rect, 2, -0.05, -0.1, 0.75);
    expect(movedBottom[2].y).toBeCloseTo(0.7, 5);
    expect(movedBottom[3].y).toBeCloseTo(0.7, 5);

    const movedLeft = translateQuadEdge(rect, 3, 0.12, -0.05, 0.75);
    expect(movedLeft[3].x).toBeCloseTo(0.27, 5);
    expect(movedLeft[0].x).toBeCloseTo(0.27, 5);
  });

  it('preserves edge angle on tilted perspective quads and clamps uniformly at canvas borders', () => {
    const tilted: Quad = [
      { x: 0.2, y: 0.15 },
      { x: 0.8, y: 0.25 },
      { x: 0.82, y: 0.82 },
      { x: 0.18, y: 0.78 },
    ];
    const origSlope = (tilted[1].y - tilted[0].y) / (tilted[1].x - tilted[0].x);

    const slid = translateQuadEdge(tilted, 0, 0, 0.1, 0.8);
    const slidSlope = (slid[1].y - slid[0].y) / (slid[1].x - slid[0].x);
    expect(slidSlope).toBeCloseTo(origSlope, 5);
    expect(slid[0].y).toBeGreaterThan(tilted[0].y);
    expect(slid[1].y).toBeGreaterThan(tilted[1].y);

    // Dragging a tilted top edge far past y = 0 must clamp uniformly without flattening its angle.
    const borderClamped = translateQuadEdge(tilted, 0, 0, -0.6, 0.8);
    const clampedSlope = (borderClamped[1].y - borderClamped[0].y) / (borderClamped[1].x - borderClamped[0].x);
    expect(borderClamped[0].y).toBeCloseTo(0, 5);
    expect(borderClamped[1].y).toBeGreaterThan(0.05);
    expect(clampedSlope).toBeCloseTo(origSlope, 5);
  });

  it('prevents dragging an edge past the opposite edge and inverting the quad', () => {
    const rect: Quad = [
      { x: 0.2, y: 0.25 },
      { x: 0.8, y: 0.25 },
      { x: 0.8, y: 0.75 },
      { x: 0.2, y: 0.75 },
    ];
    const collapsedAttempt = translateQuadEdge(rect, 0, 0, 0.9, 1);
    expect(collapsedAttempt[0].y).toBeLessThan(rect[3].y);
    expect(rect[3].y - collapsedAttempt[0].y).toBeGreaterThanOrEqual(0.039);
    expect(collapsedAttempt[0].y).toBeCloseTo(collapsedAttempt[1].y, 5);
  });

  it('accurately detects corners across clutter, perspective, shadows, printed boxes, low contrast, dark cards, small receipts, occlusion, and noise fallback', () => {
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
    const pointInQuad = (x: number, y: number, qpx: Array<[number, number]>): boolean => {
      for (let i = 0; i < 4; i++) {
        const a = qpx[i];
        const b = qpx[(i + 1) % 4];
        if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) return false;
      }
      return true;
    };
    const fillQuad = (rgba: Uint8ClampedArray, q: Quad, rgb: [number, number, number]) => {
      const qpx: Array<[number, number]> = q.map((p) => [p.x * (w - 1), p.y * (h - 1)]);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (pointInQuad(x, y, qpx)) {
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
    const assertClose = (label: string, rgba: Uint8ClampedArray, expected: Quad, tol: number) => {
      const res = detectDocumentCorners(rgba, w, h);
      expect(res.confidence, label).toBe('detected');
      const maxErr = Math.max(...[0, 1, 2, 3].map((i) => Math.hypot(res.corners[i].x - expected[i].x, res.corners[i].y - expected[i].y)));
      expect(maxErr, `${label} max corner error ${maxErr.toFixed(4)}`).toBeLessThan(tol);
    };

    // Cluttered desk with table edge, pen, and sticky note outside paper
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
    assertClose('cluttered_desk', clutter, qClutter, 0.03);

    // Perspective trapezoid
    const qPersp: Quad = [
      { x: 0.24, y: 0.16 },
      { x: 0.76, y: 0.16 },
      { x: 0.89, y: 0.86 },
      { x: 0.11, y: 0.86 },
    ];
    const persp = makeCanvas([42, 36, 30]);
    fillQuad(persp, qPersp, [244, 242, 236]);
    assertClose('perspective_trapezoid', persp, qPersp, 0.025);

    // Rotated 22 degrees
    const rad = (-22 * Math.PI) / 180;
    const ca = Math.cos(rad);
    const sa = Math.sin(rad);
    const rotPt = (dx: number, dy: number) => ({
      x: 0.5 + (dx * ca - dy * sa) / w,
      y: 0.5 + (dx * sa + dy * ca) / h,
    });
    const qRot = orderCorners([rotPt(-100, -140), rotPt(100, -140), rotPt(100, 140), rotPt(-100, 140)]);
    const rotImg = makeCanvas([38, 34, 31]);
    fillQuad(rotImg, qRot, [247, 245, 240]);
    assertClose('rotated_22deg', rotImg, qRot, 0.025);

    // Hard directional shadow across right half of paper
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
    assertClose('hard_shadow', shadow, qShadow, 0.03);

    // Shallow-angle (-3.44 deg) document with 73% hard shadow coverage
    const shRad = -0.06;
    const shC = Math.cos(shRad);
    const shS = Math.sin(shRad);
    const shPt = (dx: number, dy: number) => ({
      x: 0.5 + (dx * shC - dy * shS) / w,
      y: 0.5 + (dx * shS + dy * shC) / h,
    });
    const qShallowShadow = orderCorners([
      shPt(-108, -154),
      shPt(108, -154),
      shPt(108, 154),
      shPt(-108, 154),
    ]);
    const shallowShadow = makeCanvas([51, 44, 38]);
    fillQuad(shallowShadow, qShallowShadow, [250, 248, 242]);
    const qShadowMask = orderCorners([
      shPt(-50, -154),
      shPt(108, -154),
      shPt(108, 154),
      shPt(-50, 154),
    ]);
    fillQuad(shallowShadow, qShadowMask, [121, 121, 121]);
    assertClose('shallow_tilt_73pct_shadow', shallowShadow, qShallowShadow, 0.03);

    // Printed inner border box + dark header bar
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
    for (let row = 122; row < 330; row += 12) fillRect(boxImg, 72, row, 248, row + 4, [35, 35, 38]);
    assertClose('printed_inner_box', boxImg, qBox, 0.025);

    // Low-contrast warm wood desk with grain
    const qWood: Quad = [
      { x: 0.15, y: 0.14 },
      { x: 0.85, y: 0.14 },
      { x: 0.85, y: 0.86 },
      { x: 0.15, y: 0.86 },
    ];
    const wood = makeCanvas([222, 202, 175]);
    let seed = 1337;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const grain = ((seed >>> 24) % 9) - 4;
        const streak = ((Math.floor(y / 3) + Math.floor(x / 17)) % 5 - 2) * 2;
        const idx = (y * w + x) * 4;
        wood[idx] = Math.max(0, Math.min(255, 222 + grain + streak));
        wood[idx + 1] = Math.max(0, Math.min(255, 202 + grain + streak));
        wood[idx + 2] = Math.max(0, Math.min(255, 175 + grain + streak));
      }
    }
    fillQuad(wood, qWood, [244, 244, 242]);
    assertClose('low_contrast_wood', wood, qWood, 0.035);

    // Dark card on white desk
    const qDark: Quad = [
      { x: 0.18, y: 0.25 },
      { x: 0.82, y: 0.25 },
      { x: 0.82, y: 0.72 },
      { x: 0.18, y: 0.72 },
    ];
    const darkCard = makeCanvas([235, 235, 232]);
    fillQuad(darkCard, qDark, [28, 42, 72]);
    for (let row = 130; row < 275; row += 18) fillRect(darkCard, 80, row, 220, row + 5, [238, 242, 248]);
    assertClose('dark_card_light_desk', darkCard, qDark, 0.03);

    // Small narrow receipt
    const qReceipt: Quad = [
      { x: 0.38, y: 0.16 },
      { x: 0.6, y: 0.16 },
      { x: 0.6, y: 0.8 },
      { x: 0.38, y: 0.8 },
    ];
    const receipt = makeCanvas([40, 34, 30]);
    fillQuad(receipt, qReceipt, [245, 244, 238]);
    assertClose('small_receipt', receipt, qReceipt, 0.03);

    // Near-full-frame document (2% margin)
    const qFull: Quad = [
      { x: 0.02, y: 0.02 },
      { x: 0.98, y: 0.02 },
      { x: 0.98, y: 0.98 },
      { x: 0.02, y: 0.98 },
    ];
    const nearFull = makeCanvas([28, 25, 22]);
    fillQuad(nearFull, qFull, [248, 247, 242]);
    assertClose('near_full_frame', nearFull, qFull, 0.025);

    // Thumb occlusion on left edge
    const qThumb: Quad = [
      { x: 0.16, y: 0.14 },
      { x: 0.84, y: 0.14 },
      { x: 0.84, y: 0.86 },
      { x: 0.16, y: 0.86 },
    ];
    const thumb = makeCanvas([35, 30, 26]);
    fillQuad(thumb, qThumb, [246, 244, 239]);
    fillRect(thumb, 0, 180, 96, 235, [202, 148, 122]);
    assertClose('thumb_occlusion', thumb, qThumb, 0.035);

    // Random noise -> fallback
    const noise = new Uint8ClampedArray(w * h * 4);
    let rng = 0x12345678;
    for (let i = 0; i < noise.length; i += 4) {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      noise[i] = rng >>> 24;
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      noise[i + 1] = rng >>> 24;
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      noise[i + 2] = rng >>> 24;
      noise[i + 3] = 255;
    }
    const noiseRes = detectDocumentCorners(noise, w, h);
    expect(noiseRes.confidence).toBe('fallback');
    expect(noiseRes.corners[0].x).toBeCloseTo(0, 4);
  }, 15000);

  it('detects full-bleed digital pages and 1-2 edge clipped scans without locking onto interior tables', () => {
    const w = 198;
    const h = 256;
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
    const fillRect = (rgba: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = rgb[0];
          rgba[idx + 1] = rgb[1];
          rgba[idx + 2] = rgb[2];
        }
      }
    };
    const drawTextLines = (rgba: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, lines: number, seed: number) => {
      let s = seed;
      for (let i = 0; i < lines; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const frac = 0.55 + 0.45 * (s / 4294967296);
        const y = y0 + (y1 - y0) * (i / Math.max(1, lines - 1));
        fillRect(rgba, x0, y, x0 + (x1 - x0) * frac, y + 3, [30, 34, 38]);
      }
    };
    const assertClose = (label: string, rgba: Uint8ClampedArray, expected: Quad, tol: number) => {
      const res = detectDocumentCorners(rgba, w, h);
      expect(res.confidence, label).toBe('detected');
      const maxErr = Math.max(...[0, 1, 2, 3].map((i) => Math.hypot(res.corners[i].x - expected[i].x, res.corners[i].y - expected[i].y)));
      expect(maxErr, `${label} max corner error ${maxErr.toFixed(4)}`).toBeLessThan(tol);
    };
    const fullFrame: Quad = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];

    // 1. Full-bleed white invoice text page (AWS Page 2 pattern)
    const page2 = makeCanvas([255, 255, 255]);
    fillRect(page2, 0, 0, w, 1, [20, 20, 20]);
    drawTextLines(page2, w * 0.055, h * 0.043, w * 0.92, h * 0.64, 34, 7);
    fillRect(page2, w * 0.84, h * 0.945, w * 0.93, h * 0.96, [40, 40, 40]);
    assertClose('fullbleed_invoice_page2', page2, fullFrame, 0.015);

    // 2. Full-bleed white invoice with tinted bordered summary table (AWS Page 1 pattern)
    const page1 = makeCanvas([255, 255, 255]);
    fillRect(page1, w * 0.82, h * 0.04, w * 0.92, h * 0.1, [110, 60, 175]);
    drawTextLines(page1, w * 0.06, h * 0.06, w * 0.55, h * 0.24, 8, 11);
    const tx0 = w * 0.06;
    const ty0 = h * 0.28;
    const tx1 = w * 0.94;
    const ty1 = h * 0.62;
    fillRect(page1, tx0, ty0, tx1, ty1, [240, 242, 246]);
    fillRect(page1, tx0, ty0, tx1, ty0 + 2, [110, 115, 125]);
    fillRect(page1, tx0, ty1 - 2, tx1, ty1, [110, 115, 125]);
    fillRect(page1, tx0, ty0, tx0 + 2, ty1, [110, 115, 125]);
    fillRect(page1, tx1 - 2, ty0, tx1, ty1, [110, 115, 125]);
    drawTextLines(page1, w * 0.09, h * 0.32, w * 0.9, h * 0.58, 9, 13);
    drawTextLines(page1, w * 0.06, h * 0.68, w * 0.7, h * 0.88, 5, 17);
    assertClose('fullbleed_invoice_with_table', page1, fullFrame, 0.015);

    // 3. Full-bleed white page with thin 2px decorative border frame
    const framed = makeCanvas([255, 255, 255]);
    const fx0 = w * 0.08;
    const fy0 = h * 0.08;
    const fx1 = w * 0.92;
    const fy1 = h * 0.92;
    fillRect(framed, fx0, fy0, fx1, fy0 + 2, [60, 60, 60]);
    fillRect(framed, fx0, fy1 - 2, fx1, fy1, [60, 60, 60]);
    fillRect(framed, fx0, fy0, fx0 + 2, fy1, [60, 60, 60]);
    fillRect(framed, fx1 - 2, fy0, fx1, fy1, [60, 60, 60]);
    drawTextLines(framed, w * 0.14, h * 0.16, w * 0.86, h * 0.84, 16, 47);
    assertClose('fullbleed_printed_frame', framed, fullFrame, 0.015);

    // 4. Full-bleed off-white vignetted paper + text
    const vignetted = makeCanvas([244, 242, 237]);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dx = x / w - 0.5;
        const dy = y / h - 0.5;
        const v = Math.round(244 - 22 * (dx * dx + dy * dy));
        const idx = (y * w + x) * 4;
        vignetted[idx] = v;
        vignetted[idx + 1] = Math.max(0, v - 2);
        vignetted[idx + 2] = Math.max(0, v - 7);
      }
    }
    drawTextLines(vignetted, w * 0.07, h * 0.07, w * 0.93, h * 0.9, 28, 41);
    assertClose('fullbleed_vignetted_paper', vignetted, fullFrame, 0.015);

    // 5. Partial-frame: bottom edge clipped by frame y=1.0
    const clippedBotExpected: Quad = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 1 },
      { x: 0.1, y: 1 },
    ];
    const clippedBot = makeCanvas([60, 52, 44]);
    fillRect(clippedBot, w * 0.1, h * 0.1, w * 0.9, h, [248, 246, 240]);
    drawTextLines(clippedBot, w * 0.16, h * 0.16, w * 0.84, h * 0.92, 20, 31);
    assertClose('partial_1_edge_clipped', clippedBot, clippedBotExpected, 0.03);

    // 6. Partial-frame: left & bottom edges clipped by frame
    const clipped2Expected: Quad = [
      { x: 0, y: 0.12 },
      { x: 0.88, y: 0.12 },
      { x: 0.88, y: 1 },
      { x: 0, y: 1 },
    ];
    const clipped2 = makeCanvas([52, 46, 42]);
    fillRect(clipped2, 0, h * 0.12, w * 0.88, h, [250, 248, 242]);
    drawTextLines(clipped2, w * 0.08, h * 0.18, w * 0.82, h * 0.92, 18, 37);
    assertClose('partial_2_edges_clipped', clipped2, clipped2Expected, 0.03);
  });

  it('detects shadowed 3-side-clipped phone scans without locking onto a bright top bezel strip', () => {
    const w = 192;
    const h = 256;
    const fw = w - 1;
    const fh = h - 1;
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
    const pointInPoly = (x: number, y: number, qpx: Array<[number, number]>): boolean => {
      for (let i = 0; i < 4; i++) {
        const a = qpx[i];
        const b = qpx[(i + 1) % 4];
        if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < 0) return false;
      }
      return true;
    };
    const fillRect = (rgba: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
      for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y1)); y++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
          const idx = (y * w + x) * 4;
          rgba[idx] = rgb[0];
          rgba[idx + 1] = rgb[1];
          rgba[idx + 2] = rgb[2];
        }
      }
    };
    const drawPhonePaper = (
      rgba: Uint8ClampedArray,
      poly: Quad,
      paperRgb: [number, number, number],
      shadowRgb: [number, number, number],
    ) => {
      const qpx: Array<[number, number]> = poly.map((p) => [p.x * fw, p.y * fh]);
      for (let y = 0; y < h; y++) {
        const yn = y / fh;
        for (let x = 0; x < w; x++) {
          const xn = x / fw;
          if (!pointInPoly(x, y, qpx)) continue;
          const inShadow = (xn >= 0.36 && yn >= 0.34 && 0.72 * xn + 0.56 * yn >= 0.58) || (yn >= 0.78 && 0.5 * xn + yn >= 0.88);
          const col = inShadow ? shadowRgb : paperRgb;
          const idx = (y * w + x) * 4;
          rgba[idx] = col[0];
          rgba[idx + 1] = col[1];
          rgba[idx + 2] = col[2];
        }
      }
      fillRect(rgba, w * 0.71, h * 0.33, w * 0.9, h * 0.47, [138, 34, 40]);
      for (let r = 0; r < 6; r++) fillRect(rgba, w * 0.14, h * (0.27 + r * 0.03), w * 0.62, h * (0.27 + r * 0.03) + 3, [30, 34, 38]);
      for (let r = 0; r < 8; r++) fillRect(rgba, w * 0.11, h * (0.5 + r * 0.03), w * 0.9, h * (0.5 + r * 0.03) + 3, [30, 34, 38]);
    };
    const quadArea = (q: Quad): number => {
      let s = 0;
      for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4;
        s += q[i].x * q[j].y - q[j].x * q[i].y;
      }
      return Math.abs(s) * 0.5;
    };
    const assertClose = (label: string, rgba: Uint8ClampedArray, expected: Quad, tol: number, minArea = 0) => {
      const res = detectDocumentCorners(rgba, w, h);
      expect(res.confidence, label).toBe('detected');
      if (minArea > 0) expect(quadArea(res.corners), label).toBeGreaterThanOrEqual(minArea);
      const maxErr = Math.max(...[0, 1, 2, 3].map((i) => Math.hypot(res.corners[i].x - expected[i].x, res.corners[i].y - expected[i].y)));
      expect(maxErr, `${label} max corner error ${maxErr.toFixed(4)}`).toBeLessThanOrEqual(tol);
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

    const s1 = makeCanvas([15, 17, 19]);
    fillRect(s1, 0, 0, w, h * 0.088, [190, 200, 226]);
    fillRect(s1, 0, h * 0.082, w, h * 0.095, [140, 150, 175]);
    drawPhonePaper(s1, clippedPoly, [206, 214, 216], [98, 114, 118]);
    assertClose('phone_3side_clipped_shadow_bezel', s1, clippedExpected, 0.06, 0.65);

    const s2 = makeCanvas([138, 102, 70]);
    drawPhonePaper(s2, clippedPoly, [212, 218, 216], [108, 118, 120]);
    assertClose('phone_3side_clipped_wood_desk', s2, clippedExpected, 0.06, 0.65);

    const all4Expected: Quad = [
      { x: 0.12, y: 0.22 },
      { x: 0.86, y: 0.2 },
      { x: 0.94, y: 0.9 },
      { x: 0.06, y: 0.92 },
    ];
    const s3 = makeCanvas([15, 17, 19]);
    fillRect(s3, 0, 0, w, h * 0.08, [185, 195, 225]);
    drawPhonePaper(s3, all4Expected, [208, 214, 216], [106, 118, 122]);
    assertClose('phone_perspective_all4_shadow_bezel', s3, all4Expected, 0.05);
  });

  const projectTestQuad = (
    docW: number,
    docH: number,
    pitchDeg: number,
    yawDeg: number,
    rollDeg: number,
    fRatio: number,
    srcW: number,
    srcH: number,
    zDist: number,
  ): Quad => {
    const hw = docW * 0.5;
    const hh = docH * 0.5;
    const pts3d = [
      [-hw, -hh, 0],
      [hw, -hh, 0],
      [hw, hh, 0],
      [-hw, hh, 0],
    ];
    const [p, y, r] = [pitchDeg, yawDeg, rollDeg].map((d) => (d * Math.PI) / 180);
    const [sp, cp] = [Math.sin(p), Math.cos(p)];
    const [sy, cy] = [Math.sin(y), Math.cos(y)];
    const [sr, cr] = [Math.sin(r), Math.cos(r)];
    const f = fRatio * Math.max(srcW, srcH);
    const cx = srcW * 0.5;
    const cyImg = srcH * 0.5;

    return pts3d.map(([x, y0, z]) => {
      const y1 = y0 * cp - z * sp;
      const z1 = y0 * sp + z * cp;
      const x2 = x * cy + z1 * sy;
      const z2 = -x * sy + z1 * cy;
      const x3 = x2 * cr - y1 * sr;
      const y3 = x2 * sr + y1 * cr;
      const zp = z2 + zDist;
      return {
        x: ((f * x3) / zp + cx) / srcW,
        y: ((f * y3) / zp + cyImg) / srcH,
      };
    }) as Quad;
  };

  it('orders steep oblique corners cleanly and recovers 3D physical aspect ratio across camera angles', () => {
    const obliqueOrdered = orderCorners([
      { x: 0.92, y: 0.85 },
      { x: 0.04, y: 0.62 },
      { x: 0.38, y: 0.3 },
      { x: 0.78, y: 0.22 },
    ]);
    expect(obliqueOrdered[0]).toEqual({ x: 0.38, y: 0.3 });

    const cases: Array<[string, number, number, number, number, number, number]> = [
      ['low_50deg', 0.7071, 1, 50, 0, 0, 0.85],
      ['top_45deg', 0.7071, 1, -45, 0, 0, 0.85],
      ['side_45deg', 0.7071, 1, 0, 45, 0, 0.85],
      ['oblique_24mm', 0.7071, 1, 40, 25, 10, 0.72],
      ['oblique_35mm', 0.7071, 1, 40, 25, 10, 1.05],
      ['id_low_45deg', 1.585, 1, 45, 0, 0, 0.85],
      ['id_oblique', 1.585, 1, 35, -30, 8, 0.85],
    ];
    for (const [label, dw, dh, p, y, r, fr] of cases) {
      const quad = projectTestQuad(dw, dh, p, y, r, fr, 1200, 1600, 2.4);
      const dims = computeOutputDimensions(1200, 1600, quad, 1800);
      const gotAr = dims.width / dims.height;
      const trueAr = dw / dh;
      const relErr = Math.abs(gotAr - trueAr) / trueAr;
      expect(relErr, `${label}: ${dims.width}x${dims.height} (AR=${gotAr.toFixed(3)})`).toBeLessThan(0.08);
    }
  });

  it('detects steep low-angle, top-angle, side-angle, and oblique documents via TS detector and preserves sharp bicubic edges', () => {
    const w = 320;
    const h = 420;
    const fw = w - 1;
    const fh = h - 1;
    const scenarios: Array<[string, number, number, number]> = [
      ['ts_steep_low_48deg', 48, 0, 0],
      ['ts_steep_top_45deg', -45, 0, 0],
      ['ts_steep_side_44deg', 0, 44, 0],
      ['ts_steep_oblique', 36, 22, 8],
    ];
    for (const [label, p, yAng, r] of scenarios) {
      const expected = orderCorners(projectTestQuad(0.7071, 1, p, yAng, r, 0.85, w, h, 2.3));
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 32;
        rgba[i * 4 + 1] = 28;
        rgba[i * 4 + 2] = 24;
        rgba[i * 4 + 3] = 255;
      }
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
            rgba[idx] = 244;
            rgba[idx + 1] = 242;
            rgba[idx + 2] = 238;
          }
        }
      }
      const res = detectDocumentCorners(rgba, w, h);
      expect(res.confidence, label).toBe('detected');
      const maxErr = Math.max(
        ...[0, 1, 2, 3].map((i) => Math.hypot(res.corners[i].x - expected[i].x, res.corners[i].y - expected[i].y)),
      );
      expect(maxErr, `${label} err=${maxErr.toFixed(4)}`).toBeLessThan(0.045);
    }

    // Crisp Catmull-Rom bicubic warp check
    const bw = 64;
    const bh = 64;
    const src = new Uint8ClampedArray(bw * bh * 4);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const idx = (y * bw + x) * 4;
        const bar = x >= 28 && x < 34 && y >= 12 && y < 52;
        src[idx] = bar ? 20 : 245;
        src[idx + 1] = bar ? 22 : 245;
        src[idx + 2] = bar ? 24 : 245;
        src[idx + 3] = 255;
      }
    }
    const warped = warpPerspective(src, bw, bh, createInsetQuad(0), 96, 96);
    expect(warped[(10 * 96 + 10) * 4]).toBe(245);
    expect(warped[(48 * 96 + 46) * 4]).toBeLessThanOrEqual(24);
  });

  it('guards aspect ratio on clipped or noisy flat quads and keeps low-angle warps free of desk border bleed', () => {
    const clipped: Quad = [
      { x: 0.06, y: 0.22 },
      { x: 0.94, y: 0.23 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];
    const cDims = computeOutputDimensions(1080, 1440, clipped, 1600);
    const naiveAr = Math.max(Math.hypot(0.88 * 1080, 0.01 * 1440), 1080) / Math.max(Math.hypot(0.06 * 1080, 0.78 * 1440), Math.hypot(0.06 * 1080, 0.77 * 1440));
    expect(Math.abs(cDims.width / cDims.height - naiveAr) / naiveAr).toBeLessThan(0.015);

    const noisyFlat: Quad = [
      { x: 0.148, y: 0.122 },
      { x: 0.844, y: 0.116 },
      { x: 0.854, y: 0.878 },
      { x: 0.142, y: 0.884 },
    ];
    const fDims = computeOutputDimensions(1200, 1600, noisyFlat, 1800);
    const flatRefAr = (0.704 * 1200) / (0.762 * 1600);
    expect(Math.abs(fDims.width / fDims.height - flatRefAr) / flatRefAr).toBeLessThan(0.03);

    const w = 360;
    const h = 480;
    const fw = w - 1;
    const fh = h - 1;
    const expected = orderCorners(projectTestQuad(0.7071, 1, 42, 0, 2, 0.85, w, h, 2.35));
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const isBezel = y < h / 10;
        rgba[idx] = isBezel ? 202 : 42;
        rgba[idx + 1] = isBezel ? 208 : 30;
        rgba[idx + 2] = isBezel ? 218 : 22;
        rgba[idx + 3] = 255;
      }
    }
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
          const shadowed = (x / fw) * 0.72 + (y / fh) * 0.58 > 0.78;
          rgba[idx] = shadowed ? 114 : 238;
          rgba[idx + 1] = shadowed ? 148 : 236;
          rgba[idx + 2] = shadowed ? 152 : 230;
        }
      }
    }

    const det = detectDocumentCorners(rgba, w, h);
    expect(det.confidence).toBe('detected');
    const maxErr = Math.max(...[0, 1, 2, 3].map((i) => Math.hypot(det.corners[i].x - expected[i].x, det.corners[i].y - expected[i].y)));
    expect(maxErr).toBeLessThan(0.045);

    const dims = computeOutputDimensions(w, h, det.corners, 800);
    expect(Math.abs(dims.width / dims.height - 0.7071) / 0.7071).toBeLessThan(0.08);

    const warped = warpPerspective(rgba, w, h, det.corners, dims.width, dims.height);
    let darkRim = 0;
    for (let x = 0; x < dims.width; x++) {
      for (const y of [0, dims.height - 1]) {
        const i = (y * dims.width + x) * 4;
        if (0.299 * warped[i] + 0.587 * warped[i + 1] + 0.114 * warped[i + 2] < 95) darkRim++;
      }
    }
    for (let y = 0; y < dims.height; y++) {
      for (const x of [0, dims.width - 1]) {
        const i = (y * dims.width + x) * 4;
        if (0.299 * warped[i] + 0.587 * warped[i + 1] + 0.114 * warped[i + 2] < 95) darkRim++;
      }
    }
    expect(darkRim).toBe(0);
  });
});
