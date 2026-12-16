import { describe, expect, it } from 'vitest';
import {
  computeOutputDimensions,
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
    expect(fallback.corners[0].x).toBeCloseTo(0.06, 4);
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
    expect(noiseRes.corners[0].x).toBeCloseTo(0.06, 4);
  });
});
