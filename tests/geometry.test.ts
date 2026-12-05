import { describe, expect, it } from 'vitest';
import {
  computeOutputDimensions,
  detectDocumentCorners,
  orderCorners,
  solveHomography,
  splitBookSpreadQuads,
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

  it('splits a quad into adjacent left and right book pages', () => {
    const full: Quad = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
    ];
    const [left, right] = splitBookSpreadQuads(full);
    expect(left[1].x).toBeCloseTo(0.5, 5);
    expect(right[0].x).toBeCloseTo(0.5, 5);
    expect(left[2].x).toBeCloseTo(right[3].x, 5);
  });
});
