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
});
