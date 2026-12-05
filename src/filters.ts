import type { Adjustments, FilterPreset, Rotation } from './types';

function clampByte(v: number): number {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return v | 0;
}

function buildLuminance(rgba: Uint8ClampedArray, len: number): Uint8Array {
  const lum = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const idx = i * 4;
    lum[i] = clampByte(0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2]);
  }
  return lum;
}

// Integral image of size (w+1)*(h+1) allows O(1) local box-mean queries at any radius.
function buildIntegralImage(values: Uint8Array, w: number, h: number): Float64Array {
  const stride = w + 1;
  const sat = new Float64Array(stride * (h + 1));
  for (let y = 1; y <= h; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * w;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 1; x <= w; x++) {
      rowSum += values[srcRow + (x - 1)];
      sat[dstRow + x] = sat[prevRow + x] + rowSum;
    }
  }
  return sat;
}

function queryLocalMean(sat: Float64Array, w: number, h: number, cx: number, cy: number, radius: number): number {
  const x0 = Math.max(0, cx - radius);
  const y0 = Math.max(0, cy - radius);
  const x1 = Math.min(w - 1, cx + radius);
  const y1 = Math.min(h - 1, cy + radius);
  const stride = w + 1;
  const sum =
    sat[(y1 + 1) * stride + (x1 + 1)] -
    sat[y0 * stride + (x1 + 1)] -
    sat[(y1 + 1) * stride + x0] +
    sat[y0 * stride + x0];
  const area = (x1 - x0 + 1) * (y1 - y0 + 1);
  return sum / area;
}

function applyUnsharpMask(rgba: Uint8ClampedArray, w: number, h: number, amount: number): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(rgba.length);
  out.set(rgba);
  if (amount <= 0 || w < 3 || h < 3) return out;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const c = (y * w + x) * 4;
      const u = ((y - 1) * w + x) * 4;
      const d = ((y + 1) * w + x) * 4;
      const l = (y * w + (x - 1)) * 4;
      const r = (y * w + (x + 1)) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const blur = (rgba[c + ch] * 4 + rgba[u + ch] + rgba[d + ch] + rgba[l + ch] + rgba[r + ch]) * 0.125;
        out[c + ch] = clampByte(rgba[c + ch] + amount * (rgba[c + ch] - blur));
      }
    }
  }
  return out;
}

function stretchChannelBounds(lum: Uint8Array): { low: number; high: number } {
  const hist = new Uint32Array(256);
  for (let i = 0; i < lum.length; i++) hist[lum[i]]++;
  const total = lum.length;
  const lowCut = total * 0.015;
  const highCut = total * 0.985;
  let acc = 0;
  let low = 0;
  let high = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowCut) {
      low = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highCut) {
      high = v;
      break;
    }
  }
  if (high <= low + 12) return { low: 0, high: 255 };
  return { low, high };
}

export function applyFilterPipeline(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  preset: FilterPreset,
  adj: Adjustments,
): Uint8ClampedArray<ArrayBuffer> {
  const pixelCount = width * height;
  let out = new Uint8ClampedArray(rgba.length);
  out.set(rgba);

  if (preset === 'grayscale') {
    const lum = buildLuminance(rgba, pixelCount);
    const { low, high } = stretchChannelBounds(lum);
    const scale = 255 / (high - low);
    for (let i = 0; i < pixelCount; i++) {
      const v = clampByte((lum[i] - low) * scale);
      const idx = i * 4;
      out[idx] = v;
      out[idx + 1] = v;
      out[idx + 2] = v;
      out[idx + 3] = 255;
    }
  } else if (preset === 'bw') {
    const lum = buildLuminance(rgba, pixelCount);
    const sat = buildIntegralImage(lum, width, height);
    const radius = Math.max(8, Math.floor(Math.min(width, height) / 28));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const localMean = queryLocalMean(sat, width, height, x, y, radius);
        const val = lum[i] < localMean * 0.87 - 6 ? 0 : 255;
        const idx = i * 4;
        out[idx] = val;
        out[idx + 1] = val;
        out[idx + 2] = val;
        out[idx + 3] = 255;
      }
    }
  } else if (preset === 'deshadow' || preset === 'smart_hd' || preset === 'ink_save') {
    const lum = buildLuminance(rgba, pixelCount);
    const sat = buildIntegralImage(lum, width, height);
    const radius = Math.max(12, Math.floor(Math.min(width, height) / 11));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const idx = i * 4;
        const bg = Math.max(42, queryLocalMean(sat, width, height, x, y, radius) * 1.08);
        const normScale = 244 / bg;
        let r = rgba[idx] * normScale;
        let g = rgba[idx + 1] * normScale;
        let b = rgba[idx + 2] * normScale;

        if (preset === 'smart_hd') {
          const avg = (r + g + b) / 3;
          if (avg > 214) {
            r = 255;
            g = 255;
            b = 255;
          } else {
            r = (r - 128) * 1.24 + 122;
            g = (g - 128) * 1.24 + 122;
            b = (b - 128) * 1.24 + 122;
          }
        } else if (preset === 'ink_save') {
          const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const v = gray > 186 ? 255 : Math.max(54, Math.min(240, (gray - 120) * 1.1 + 128));
          r = v;
          g = v;
          b = v;
        } else {
          r = (r - 128) * 1.12 + 128;
          g = (g - 128) * 1.12 + 128;
          b = (b - 128) * 1.12 + 128;
        }

        out[idx] = clampByte(r);
        out[idx + 1] = clampByte(g);
        out[idx + 2] = clampByte(b);
        out[idx + 3] = 255;
      }
    }
    if (preset === 'smart_hd') {
      out = applyUnsharpMask(out, width, height, 0.55);
    }
  } else if (preset === 'enhance') {
    const lum = buildLuminance(rgba, pixelCount);
    const { low, high } = stretchChannelBounds(lum);
    const scale = 255 / (high - low);
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      const r0 = (rgba[idx] - low) * scale;
      const g0 = (rgba[idx + 1] - low) * scale;
      const b0 = (rgba[idx + 2] - low) * scale;
      const l = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0;
      const satBoost = 1.18;
      out[idx] = clampByte(l + (r0 - l) * satBoost);
      out[idx + 1] = clampByte(l + (g0 - l) * satBoost);
      out[idx + 2] = clampByte(l + (b0 - l) * satBoost);
      out[idx + 3] = 255;
    }
    out = applyUnsharpMask(out, width, height, 0.3);
  } else if (preset === 'brighten') {
    const gamma = 0.72;
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      lut[v] = clampByte(255 * Math.pow(v / 255, gamma));
    }
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      out[idx] = lut[rgba[idx]];
      out[idx + 1] = lut[rgba[idx + 1]];
      out[idx + 2] = lut[rgba[idx + 2]];
      out[idx + 3] = 255;
    }
  } else if (preset === 'sharpen') {
    out = applyUnsharpMask(out, width, height, 0.85);
  }

  if (adj.brightness !== 0 || adj.contrast !== 0) {
    const brightOffset = adj.brightness * 1.4;
    const c = (adj.contrast / 50) * 128;
    const factor = (259 * (c + 255)) / (255 * (259 - c));
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      out[idx] = clampByte(factor * (out[idx] + brightOffset - 128) + 128);
      out[idx + 1] = clampByte(factor * (out[idx + 1] + brightOffset - 128) + 128);
      out[idx + 2] = clampByte(factor * (out[idx + 2] + brightOffset - 128) + 128);
    }
  }

  if (adj.sharpness > 0) {
    out = applyUnsharpMask(out, width, height, (adj.sharpness / 100) * 1.1);
  }

  return out;
}

export function rotateRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  rotation: Rotation,
): { data: Uint8ClampedArray<ArrayBuffer>; width: number; height: number } {
  if (rotation === 0) {
    const copy = new Uint8ClampedArray(rgba.length);
    copy.set(rgba);
    return { data: copy, width, height };
  }

  const outW = rotation === 90 || rotation === 270 ? height : width;
  const outH = rotation === 90 || rotation === 270 ? width : height;
  const out = new Uint8ClampedArray(outW * outH * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let nx = x;
      let ny = y;
      if (rotation === 90) {
        nx = height - 1 - y;
        ny = x;
      } else if (rotation === 180) {
        nx = width - 1 - x;
        ny = height - 1 - y;
      } else if (rotation === 270) {
        nx = y;
        ny = width - 1 - x;
      }
      const srcIdx = (y * width + x) * 4;
      const dstIdx = (ny * outW + nx) * 4;
      out[dstIdx] = rgba[srcIdx];
      out[dstIdx + 1] = rgba[srcIdx + 1];
      out[dstIdx + 2] = rgba[srcIdx + 2];
      out[dstIdx + 3] = rgba[srcIdx + 3];
    }
  }

  return { data: out, width: outW, height: outH };
}
