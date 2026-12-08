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

interface BgField {
  data: Uint8Array;
  w: number;
  h: number;
  scale: number;
}

// Monotonic deque scans a 1D strided line in O(len) time regardless of filter radius.
function slideExtrema1d(
  src: Uint8Array,
  srcOffset: number,
  len: number,
  srcStep: number,
  dst: Uint8Array,
  dstOffset: number,
  dstStep: number,
  radius: number,
  isMax: boolean,
  dq: Int32Array,
): void {
  let head = 0;
  let tail = 0;
  let pushIdx = 0;

  for (let outIdx = 0; outIdx < len; outIdx++) {
    const hi = Math.min(len - 1, outIdx + radius);
    while (pushIdx <= hi) {
      const v = src[srcOffset + pushIdx * srcStep];
      while (tail > head) {
        const backVal = src[srcOffset + dq[tail - 1] * srcStep];
        if (isMax ? v >= backVal : v <= backVal) {
          tail--;
        } else {
          break;
        }
      }
      dq[tail++] = pushIdx;
      pushIdx++;
    }
    const lo = Math.max(0, outIdx - radius);
    while (head < tail && dq[head] < lo) {
      head++;
    }
    dst[dstOffset + outIdx * dstStep] = src[srcOffset + dq[head] * srcStep];
  }
}

function morphExtrema2d(
  src: Uint8Array,
  w: number,
  h: number,
  radius: number,
  isMax: boolean,
  tmp: Uint8Array,
  dq: Int32Array,
): Uint8Array {
  for (let y = 0; y < h; y++) {
    const off = y * w;
    slideExtrema1d(src, off, w, 1, tmp, off, 1, radius, isMax, dq);
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    slideExtrema1d(tmp, x, h, w, out, x, w, radius, isMax, dq);
  }
  return out;
}

function estimateBgField(plane: Uint8Array, w: number, h: number, baseRadius: number): BgField {
  const maxDim = Math.max(w, h);
  const scale = maxDim < 380 || w < 4 || h < 4 ? 1 : maxDim < 900 ? 2 : maxDim < 1400 ? 3 : 4;

  if (scale > 1) {
    const dw = Math.ceil(w / scale);
    const dh = Math.ceil(h / scale);
    const ds = new Uint8Array(dw * dh);
    for (let dy = 0; dy < dh; dy++) {
      const yStart = dy * scale;
      const yEnd = Math.min(h, yStart + scale);
      for (let dx = 0; dx < dw; dx++) {
        const xStart = dx * scale;
        const xEnd = Math.min(w, xStart + scale);
        let sum = 0;
        let count = 0;
        for (let y = yStart; y < yEnd; y++) {
          const rowOff = y * w;
          for (let x = xStart; x < xEnd; x++) {
            sum += plane[rowOff + x];
            count++;
          }
        }
        ds[dy * dw + dx] = (sum / Math.max(1, count)) | 0;
      }
    }
    const tmp = new Uint8Array(dw * dh);
    const dq = new Int32Array(Math.max(dw, dh));
    const rDs = Math.max(4, Math.floor(baseRadius / scale));
    const dilated = morphExtrema2d(ds, dw, dh, rDs, true, tmp, dq);
    const closed = morphExtrema2d(dilated, dw, dh, rDs, false, tmp, dq);
    return { data: closed, w: dw, h: dh, scale };
  }

  const tmp = new Uint8Array(w * h);
  const dq = new Int32Array(Math.max(w, h));
  const r = Math.max(4, baseRadius);
  const dilated = morphExtrema2d(plane, w, h, r, true, tmp, dq);
  const closed = morphExtrema2d(dilated, w, h, r, false, tmp, dq);
  return { data: closed, w, h, scale: 1 };
}

function sampleBgField(bg: BgField, x: number, y: number): number {
  if (bg.scale <= 1) {
    return bg.data[y * bg.w + x];
  }
  const invScale = 1 / bg.scale;
  const fx = Math.max(0, Math.min(bg.w - 1, (x + 0.5) * invScale - 0.5));
  const fy = Math.max(0, Math.min(bg.h - 1, (y + 0.5) * invScale - 0.5));
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = Math.min(bg.w - 1, x0 + 1);
  const y1 = Math.min(bg.h - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const c00 = bg.data[y0 * bg.w + x0];
  const c10 = bg.data[y0 * bg.w + x1];
  const c01 = bg.data[y1 * bg.w + x0];
  const c11 = bg.data[y1 * bg.w + x1];
  const top = c00 + (c10 - c00) * tx;
  const bot = c01 + (c11 - c01) * tx;
  return top + (bot - top) * ty;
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
    const radius = Math.max(4, Math.min(34, Math.floor(Math.min(width, height) / 18)));
    const bg = estimateBgField(lum, width, height, radius);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const localBg = sampleBgField(bg, x, y);
        const val = lum[i] < localBg * 0.79 - 6 ? 0 : 255;
        const idx = i * 4;
        out[idx] = val;
        out[idx + 1] = val;
        out[idx + 2] = val;
        out[idx + 3] = 255;
      }
    }
  } else if (preset === 'deshadow' || preset === 'smart_hd' || preset === 'ink_save') {
    const rPlane = new Uint8Array(pixelCount);
    const gPlane = new Uint8Array(pixelCount);
    const bPlane = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      rPlane[i] = rgba[idx];
      gPlane[i] = rgba[idx + 1];
      bPlane[i] = rgba[idx + 2];
    }
    const radius = Math.max(4, Math.min(42, Math.floor(Math.min(width, height) / 14)));
    const bgR = estimateBgField(rPlane, width, height, radius);
    const bgG = estimateBgField(gPlane, width, height, radius);
    const bgB = estimateBgField(bPlane, width, height, radius);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const idx = i * 4;
        let r = rgba[idx] * (246 / Math.max(52, sampleBgField(bgR, x, y)));
        let g = rgba[idx + 1] * (246 / Math.max(52, sampleBgField(bgG, x, y)));
        let b = rgba[idx + 2] * (246 / Math.max(52, sampleBgField(bgB, x, y)));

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
          r = (r - 128) * 1.14 + 132;
          g = (g - 128) * 1.14 + 132;
          b = (b - 128) * 1.14 + 132;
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
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      lut[v] = clampByte(factor * (v + brightOffset - 128) + 128);
    }
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      out[idx] = lut[out[idx]];
      out[idx + 1] = lut[out[idx + 1]];
      out[idx + 2] = lut[out[idx + 2]];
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
