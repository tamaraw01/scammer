import { describe, expect, it } from 'vitest';
import { applyFilterPipeline, rotateRgba } from '../src/filters';
import { DEFAULT_ADJUSTMENTS, FILTER_META } from '../src/types';

function makeShadedTextSample(w = 64, h = 64): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const isText = x >= 24 && x <= 40 && y >= 24 && y <= 28;
      const bg = x > w / 2 ? 125 : 235;
      const val = isText ? 22 : bg;
      data[idx] = val;
      data[idx + 1] = isText ? 20 : bg - 4;
      data[idx + 2] = isText ? 18 : bg - 8;
      data[idx + 3] = 255;
    }
  }
  return data;
}

describe('filters', () => {
  it('supports every filter preset without changing dimensions or alpha', () => {
    const src = makeShadedTextSample(48, 48);
    for (const meta of FILTER_META) {
      const out = applyFilterPipeline(src, 48, 48, meta.id, DEFAULT_ADJUSTMENTS);
      expect(out.length).toBe(src.length);
      expect(out[3]).toBe(255);
    }
  });

  it('produces binary 0/255 output for bw preset and neutral channels for grayscale', () => {
    const src = makeShadedTextSample(48, 48);
    const bw = applyFilterPipeline(src, 48, 48, 'bw', DEFAULT_ADJUSTMENTS);
    for (let i = 0; i < bw.length; i += 4) {
      expect([0, 255]).toContain(bw[i]);
      expect(bw[i]).toBe(bw[i + 1]);
      expect(bw[i]).toBe(bw[i + 2]);
    }

    const gray = applyFilterPipeline(src, 48, 48, 'grayscale', DEFAULT_ADJUSTMENTS);
    for (let i = 0; i < gray.length; i += 4) {
      expect(gray[i]).toBe(gray[i + 1]);
      expect(gray[i]).toBe(gray[i + 2]);
    }
  });

  it('normalizes shadowed paper with deshadow and softens dark ink with ink_save', () => {
    const src = makeShadedTextSample(64, 64);
    const deshadowed = applyFilterPipeline(src, 64, 64, 'deshadow', DEFAULT_ADJUSTMENTS);
    const shadowCornerIdx = (10 * 64 + 55) * 4;
    expect(deshadowed[shadowCornerIdx]).toBeGreaterThan(src[shadowCornerIdx] + 60);

    const inkSaved = applyFilterPipeline(src, 64, 64, 'ink_save', DEFAULT_ADJUSTMENTS);
    const textIdx = (26 * 64 + 30) * 4;
    expect(inkSaved[textIdx]).toBeGreaterThanOrEqual(54);
  });

  it('removes sharp hard shadows right at the boundary while preserving dark ink', () => {
    const w = 64;
    const h = 64;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const inShadow = x >= 32;
        const isText = y >= 26 && y <= 30 && ((x >= 10 && x < 24) || (x >= 40 && x < 54));
        if (isText) {
          src[idx] = inShadow ? 14 : 24;
          src[idx + 1] = inShadow ? 15 : 22;
          src[idx + 2] = inShadow ? 18 : 20;
        } else if (inShadow) {
          src[idx] = 104;
          src[idx + 1] = 112;
          src[idx + 2] = 126;
        } else {
          src[idx] = 238;
          src[idx + 1] = 230;
          src[idx + 2] = 218;
        }
        src[idx + 3] = 255;
      }
    }

    const hd = applyFilterPipeline(src, w, h, 'smart_hd', DEFAULT_ADJUSTMENTS);
    const edgeShadowIdx = (10 * w + 33) * 4;
    const shadowTextIdx = (28 * w + 46) * 4;
    expect(hd[edgeShadowIdx]).toBe(255);
    expect(hd[edgeShadowIdx + 2]).toBe(255);
    expect(hd[shadowTextIdx]).toBeLessThan(70);
  });

  it('rotates RGBA buffers cleanly by 90, 180, and 270 degrees', () => {
    const w = 4;
    const h = 2;
    const src = new Uint8ClampedArray(w * h * 4);
    src[0] = 200;
    src[3] = 255;

    const r90 = rotateRgba(src, w, h, 90);
    expect(r90.width).toBe(2);
    expect(r90.height).toBe(4);
    expect(r90.data[(0 * 2 + 1) * 4]).toBe(200);

    const r180 = rotateRgba(src, w, h, 180);
    expect(r180.width).toBe(4);
    expect(r180.height).toBe(2);
    expect(r180.data[(1 * 4 + 3) * 4]).toBe(200);

    const r270 = rotateRgba(src, w, h, 270);
    expect(r270.width).toBe(2);
    expect(r270.height).toBe(4);
    expect(r270.data[(3 * 2 + 0) * 4]).toBe(200);
  });
});
