import { describe, expect, it } from 'vitest';
import { applyFilterPipeline, recommendFilterPreset, rotateRgba } from '../src/filters';
import { DEFAULT_ADJUSTMENTS, FILTER_META, type Quad } from '../src/types';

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

  it('preserves rich color photos and smooth anti-aliased transitions under smart_hd', () => {
    const w = 80;
    const h = 80;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        let r = 238;
        let g = 232;
        let b = 224;
        if (x >= 44 && x < 72 && y >= 12 && y < 44) {
          if (x >= 52 && x < 64 && y >= 30 && y < 44) {
            r = 160;
            g = 174;
            b = 178;
          } else {
            r = 172;
            g = 42;
            b = 46;
          }
        } else if (y === 60 && x >= 10 && x < 70) {
          const v = 170 + (x - 10);
          r = v;
          g = v;
          b = v;
        } else if (y >= 64 && x >= 44) {
          r = 75;
          g = 125;
          b = 126;
        } else if (x >= 40) {
          r = 104;
          g = 114;
          b = 126;
        }
        src[idx] = r;
        src[idx + 1] = g;
        src[idx + 2] = b;
        src[idx + 3] = 255;
      }
    }

    const hd = applyFilterPipeline(src, w, h, 'smart_hd', DEFAULT_ADJUSTMENTS);
    expect(hd[(10 * w + 10) * 4]).toBeGreaterThanOrEqual(252);
    const cyanShadowIdx = (74 * w + 68) * 4;
    expect(hd[cyanShadowIdx]).toBe(255);
    expect(hd[cyanShadowIdx + 1]).toBe(255);
    expect(hd[cyanShadowIdx + 2]).toBe(255);

    const redPhoto = (20 * w + 48) * 4;
    expect(hd[redPhoto]).toBeGreaterThan(165);
    expect(hd[redPhoto] - hd[redPhoto + 1]).toBeGreaterThan(85);

    const shirtPx = (38 * w + 58) * 4;
    expect(hd[shirtPx]).toBeGreaterThan(180);

    const rampPrev = hd[(60 * w + 50) * 4];
    const rampNext = hd[(60 * w + 51) * 4];
    expect(Math.abs(rampPrev - rampNext)).toBeLessThan(25);
  });

  it('preserves portrait face and light-blue shirt while neutralizing cyan-veiled shadow ink', () => {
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
        } else if (y >= 124 && y < 128 && x >= 86 && x < 126) {
          r = 25;
          g = 55;
          b = 132;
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

    const hd = applyFilterPipeline(src, w, h, 'smart_hd', DEFAULT_ADJUSTMENTS);
    const corner = (182 * w + 138) * 4;
    expect([hd[corner], hd[corner + 1], hd[corner + 2]]).toEqual([255, 255, 255]);

    const blackInk = (110 * w + 106) * 4;
    expect(hd[blackInk]).toBeLessThan(65);
    expect(Math.abs(hd[blackInk] - hd[blackInk + 1])).toBeLessThanOrEqual(6);
    expect(Math.abs(hd[blackInk + 1] - hd[blackInk + 2])).toBeLessThanOrEqual(6);

    const blueInk = (126 * w + 106) * 4;
    expect(hd[blueInk + 2]).toBeGreaterThan(hd[blueInk] + 45);

    const face = (42 * w + 128) * 4;
    expect(hd[face]).toBeGreaterThan(hd[face + 1]);
    expect(hd[face + 1]).toBeGreaterThan(hd[face + 2]);
    expect(hd[face]).toBeLessThan(245);

    const shirt = (72 * w + 128) * 4;
    expect(hd[shirt]).toBeLessThan(240);
    expect(hd[shirt + 2]).toBeGreaterThan(hd[shirt]);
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

  it('recommends original for clean white digital pages, smart_hd for shadowed paper, and enhance for colorful cards', () => {
    const w = 64;
    const h = 64;
    const fullQuad: Quad = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ];

    // 1. Clean digital white document -> 'original'
    const digital = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const ink = y % 8 === 2 && x >= 8 && x <= 54;
        const v = ink ? 30 : 254;
        digital[idx] = v;
        digital[idx + 1] = v;
        digital[idx + 2] = v;
        digital[idx + 3] = 255;
      }
    }
    expect(recommendFilterPreset(digital, w, h, fullQuad)).toBe('original');

    // 2. Camera paper photo with hard shadow (210 vs 105) -> 'smart_hd'
    const paper = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const sh = x + y > 64;
        paper[idx] = sh ? 98 : 206;
        paper[idx + 1] = sh ? 114 : 214;
        paper[idx + 2] = sh ? 118 : 216;
        paper[idx + 3] = 255;
      }
    }
    expect(recommendFilterPreset(paper, w, h, fullQuad)).toBe('smart_hd');

    // 3. Saturated colorful photo / dark card -> 'enhance'
    const card = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        card[idx] = 28;
        card[idx + 1] = y < 32 ? 82 : 138;
        card[idx + 2] = x < 32 ? 156 : 72;
        card[idx + 3] = 255;
      }
    }
    expect(recommendFilterPreset(card, w, h, fullQuad)).toBe('enhance');

    // 4. Heavily shadowed cool-cyan phone paper (~70% shadowed cyan + ~30% lit white paper) -> 'smart_hd'
    const heavyShadowPaper = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const shadowed = x + y > 40;
        heavyShadowPaper[idx] = shadowed ? 55 : 208;
        heavyShadowPaper[idx + 1] = shadowed ? 108 : 216;
        heavyShadowPaper[idx + 2] = shadowed ? 110 : 212;
        heavyShadowPaper[idx + 3] = 255;
      }
    }
    expect(recommendFilterPreset(heavyShadowPaper, w, h, fullQuad)).toBe('smart_hd');
  });
});
