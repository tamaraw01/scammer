import type { Adjustments, FilterPreset, Quad, Rotation } from './types';

function clampByte(v: number): number {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return v | 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

const SMART_HD_NEUTRAL_LUT = new Float32Array(257);
const SMART_HD_COLOR_LUT = new Float32Array(257);
const SMART_HD_PHOTO_LUT = new Float32Array(257);
for (let i = 0; i <= 256; i++) {
  const v = i / 256;
  SMART_HD_NEUTRAL_LUT[i] = Math.pow(v, 1.48);
  SMART_HD_COLOR_LUT[i] = Math.pow(v, 1.14);
  SMART_HD_PHOTO_LUT[i] = Math.pow(v, 1.06);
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

interface SmartHdField {
  data: Float32Array;
  w: number;
  h: number;
  scale: number;
}

function sampleSmartHdField(field: SmartHdField, x: number, y: number): number {
  if (field.scale <= 1) {
    return field.data[y * field.w + x];
  }
  const invScale = 1 / field.scale;
  const fx = Math.max(0, Math.min(field.w - 1, (x + 0.5) * invScale - 0.5));
  const fy = Math.max(0, Math.min(field.h - 1, (y + 0.5) * invScale - 0.5));
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = Math.min(field.w - 1, x0 + 1);
  const y1 = Math.min(field.h - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const c00 = field.data[y0 * field.w + x0];
  const c10 = field.data[y0 * field.w + x1];
  const c01 = field.data[y1 * field.w + x0];
  const c11 = field.data[y1 * field.w + x1];
  const top = c00 + (c10 - c00) * tx;
  const bot = c01 + (c11 - c01) * tx;
  return top + (bot - top) * ty;
}

function boxBlurF323x3(src: Float32Array, w: number, h: number, passes: number): Float32Array {
  let cur = new Float32Array(src);
  let nxt = new Float32Array(w * h);
  const wm1 = w - 1;
  const hm1 = h - 1;
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const ym = Math.max(0, y - 1) * w;
      const y0 = y * w;
      const yp = Math.min(hm1, y + 1) * w;
      for (let x = 0; x < w; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(wm1, x + 1);
        nxt[y0 + x] =
          (cur[ym + xm] +
            cur[ym + x] +
            cur[ym + xp] +
            cur[y0 + xm] +
            cur[y0 + x] +
            cur[y0 + xp] +
            cur[yp + xm] +
            cur[yp + x] +
            cur[yp + xp]) /
          9;
      }
    }
    const swap = cur;
    cur = nxt;
    nxt = swap;
  }
  return cur;
}

function edgePreserveSmooth3x3(src: Float32Array, w: number, h: number, passes: number): Float32Array {
  let cur = new Float32Array(src);
  let nxt = new Float32Array(w * h);
  const wm1 = w - 1;
  const hm1 = h - 1;
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const ym = Math.max(0, y - 1) * w;
      const y0 = y * w;
      const yp = Math.min(hm1, y + 1) * w;
      for (let x = 0; x < w; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(wm1, x + 1);
        const center = cur[y0 + x];
        let sum = 0;
        let cnt = 0;
        const vals = [
          cur[ym + xm],
          cur[ym + x],
          cur[ym + xp],
          cur[y0 + xm],
          center,
          cur[y0 + xp],
          cur[yp + xm],
          cur[yp + x],
          cur[yp + xp],
        ];
        for (let k = 0; k < 9; k++) {
          const v = vals[k];
          if (Math.abs(v - center) <= 26) {
            sum += v;
            cnt++;
          }
        }
        nxt[y0 + x] = sum / Math.max(1, cnt);
      }
    }
    const swap = cur;
    cur = nxt;
    nxt = swap;
  }
  return cur;
}

// Four-axis nearest unmasked paper average seeds photo/graphic interiors before closing or SOR.
function fillMaskedFromBoundaryU8(src: Uint8Array, mask: Uint8Array, w: number, h: number): Uint8Array {
  const n = w * h;
  const out = new Uint8Array(src);
  const sum = new Float32Array(n);
  const cnt = new Uint8Array(n);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let last = -1;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (mask[i] === 0) last = src[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
    last = -1;
    for (let x = w - 1; x >= 0; x--) {
      const i = row + x;
      if (mask[i] === 0) last = src[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
  }
  for (let x = 0; x < w; x++) {
    let last = -1;
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      if (mask[i] === 0) last = src[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
    last = -1;
    for (let y = h - 1; y >= 0; y--) {
      const i = y * w + x;
      if (mask[i] === 0) last = src[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (mask[i] !== 0 && cnt[i] > 0) {
      out[i] = clampByte(sum[i] / cnt[i] + 0.5);
    }
  }
  return out;
}

function fillMaskedFromBoundaryF32(bg: Float32Array, mask: Uint8Array, w: number, h: number): void {
  const n = w * h;
  const sum = new Float32Array(n);
  const cnt = new Uint8Array(n);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let last = -1;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (mask[i] === 0) last = bg[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
    last = -1;
    for (let x = w - 1; x >= 0; x--) {
      const i = row + x;
      if (mask[i] === 0) last = bg[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
  }
  for (let x = 0; x < w; x++) {
    let last = -1;
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      if (mask[i] === 0) last = bg[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
    last = -1;
    for (let y = h - 1; y >= 0; y--) {
      const i = y * w + x;
      if (mask[i] === 0) last = bg[i];
      else if (last >= 0) {
        sum[i] += last;
        cnt[i]++;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (mask[i] !== 0 && cnt[i] > 0) {
      bg[i] = sum[i] / cnt[i];
    }
  }
}

function detectSmartHdPhotoMasks(
  dsR: Uint8Array,
  dsG: Uint8Array,
  dsB: Uint8Array,
  bw: number,
  bh: number,
): { inpaintMask: Uint8Array; photoMask: Float32Array } {
  const n = bw * bh;
  const lumHist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    lumHist[clampByte(0.299 * dsR[i] + 0.587 * dsG[i] + 0.114 * dsB[i])]++;
  }
  const p72Target = Math.floor((n * 72) / 100);
  let acc = 0;
  let pThresh = 180;
  for (let v = 0; v < 256; v++) {
    acc += lumHist[v];
    if (acc >= p72Target) {
      pThresh = v;
      break;
    }
  }
  // Median (R - B) on bright paper pixels cancels warm tungsten paper tint in skin detection.
  const rbHist = new Uint32Array(511);
  let rbCount = 0;
  for (let i = 0; i < n; i++) {
    const l = clampByte(0.299 * dsR[i] + 0.587 * dsG[i] + 0.114 * dsB[i]);
    if (l >= pThresh) {
      const rb = Math.max(0, Math.min(510, dsR[i] - dsB[i] + 255));
      rbHist[rb]++;
      rbCount++;
    }
  }
  let paperRb = 0;
  if (rbCount > 0) {
    const mid = Math.floor(rbCount / 2);
    let rAcc = 0;
    for (let bin = 0; bin < 511; bin++) {
      rAcc += rbHist[bin];
      if (rAcc >= mid) {
        paperRb = bin - 255;
        break;
      }
    }
  }

  const seeds = new Uint8Array(n);
  const skinSeeds = new Uint8Array(n);
  const dsLum = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = dsR[i];
    const g = dsG[i];
    const b = dsB[i];
    dsLum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const chroma = mx - mn;
    const sat = mx > 1 ? chroma / mx : 0;
    // Deep cool sky shadows on white paper can reach sat ~0.52 with g ~ b >> r;
    // require stronger chroma/sat for dark cyan so shadows never seed photo masks.
    const isCoolShadowCyan = g > r && b > r && Math.abs(g - b) <= 16 && mx < 165 && paperRb <= 6;
    const isVivid = isCoolShadowCyan ? sat >= 0.64 && chroma >= 55 : sat >= 0.45 && chroma >= 40;
    const isSkin = r > g && g > b && sat >= 0.28 && r - b - paperRb >= 34 && mx >= 55 && mx <= 232;
    if (isSkin) skinSeeds[i] = 1;
    if (isVivid || isSkin) seeds[i] = 1;
  }

  const cleanSeeds = new Uint8Array(n);
  for (let y = 0; y < bh; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(bh - 1, y + 1);
    for (let x = 0; x < bw; x++) {
      const idx = y * bw + x;
      if (seeds[idx] === 0) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(bw - 1, x + 1);
      let cnt = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * bw;
        for (let nx = x0; nx <= x1; nx++) cnt += seeds[row + nx];
      }
      if (cnt >= 3) cleanSeeds[idx] = 1;
    }
  }

  const dilSeeds = new Uint8Array(n);
  for (let y = 0; y < bh; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(bh - 1, y + 1);
    for (let x = 0; x < bw; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(bw - 1, x + 1);
      let hit = 0;
      for (let ny = y0; ny <= y1 && !hit; ny++) {
        const row = ny * bw;
        for (let nx = x0; nx <= x1; nx++) {
          if (cleanSeeds[row + nx] !== 0) {
            hit = 1;
            break;
          }
        }
      }
      dilSeeds[y * bw + x] = hit;
    }
  }

  const visited = new Uint8Array(n);
  const photoBin = new Uint8Array(n);
  const queue = new Int32Array(n);
  const maxBboxArea = Math.floor(n / 2);

  for (let start = 0; start < n; start++) {
    if (dilSeeds[start] === 0 || visited[start] !== 0) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let minX = bw;
    let maxX = 0;
    let minY = bh;
    let maxY = 0;
    let seedCnt = 0;
    let skinCnt = 0;

    while (head < tail) {
      const cur = queue[head++];
      const cy = Math.floor(cur / bw);
      const cx = cur - cy * bw;
      if (cleanSeeds[cur] !== 0) {
        seedCnt++;
        if (skinSeeds[cur] !== 0) skinCnt++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
      }
      if (cx > 0) {
        const ni = cur - 1;
        if (dilSeeds[ni] !== 0 && visited[ni] === 0) {
          visited[ni] = 1;
          queue[tail++] = ni;
        }
      }
      if (cx + 1 < bw) {
        const ni = cur + 1;
        if (dilSeeds[ni] !== 0 && visited[ni] === 0) {
          visited[ni] = 1;
          queue[tail++] = ni;
        }
      }
      if (cy > 0) {
        const ni = cur - bw;
        if (dilSeeds[ni] !== 0 && visited[ni] === 0) {
          visited[ni] = 1;
          queue[tail++] = ni;
        }
      }
      if (cy + 1 < bh) {
        const ni = cur + bw;
        if (dilSeeds[ni] !== 0 && visited[ni] === 0) {
          visited[ni] = 1;
          queue[tail++] = ni;
        }
      }
    }

    if (seedCnt < 16) continue;
    const cbw = maxX - minX + 1;
    const cbh = maxY - minY + 1;
    const bboxArea = cbw * cbh;
    const fillRatio = seedCnt / Math.max(1, bboxArea);
    const aspect = Math.max(cbw / Math.max(1, cbh), cbh / Math.max(1, cbw));

    // Complete rectangular photo bounding boxes so faces and white/light-blue shirts stay protected.
    if (
      cbw >= 8 &&
      cbh >= 8 &&
      seedCnt >= 28 &&
      bboxArea <= maxBboxArea &&
      fillRatio >= 0.22 &&
      aspect <= 3.5
    ) {
      let extMaxY = maxY;
      // Extend portrait boxes downward across light-colored shirts bounded by photo edges.
      if (skinCnt >= 6 && cbh < Math.floor(cbw * 1.38) && maxY + 1 < bh) {
        const yLimit = Math.min(bh - 1, minY + Math.round(cbw * 1.48));
        const bx0 = cbw > 2 ? minX + 1 : minX;
        const bx1 = cbw > 2 ? maxX - 1 : maxX;
        let misses = 0;
        for (let y = maxY + 1; y <= yLimit; y++) {
          const row = y * bw;
          let bandSum = 0;
          let bandCnt = 0;
          for (let x = bx0; x <= bx1; x++) {
            bandSum += dsLum[row + x];
            bandCnt++;
          }
          const bandLum = bandSum / Math.max(1, bandCnt);

          let marginSum = 0;
          let marginCnt = 0;
          if (minX >= 4) {
            const lx0 = Math.max(0, minX - 8);
            const lx1 = Math.max(0, minX - 2);
            for (let x = lx0; x < lx1; x++) {
              marginSum += dsLum[row + x];
              marginCnt++;
            }
          }
          if (maxX + 4 < bw) {
            const rx0 = maxX + 3;
            const rx1 = Math.min(bw, maxX + 9);
            for (let x = rx0; x < rx1; x++) {
              marginSum += dsLum[row + x];
              marginCnt++;
            }
          }
          if (marginCnt === 0) break;
          const marginLum = marginSum / marginCnt;
          const diff = marginLum - bandLum;

          let borderEdge = 0;
          if (minX >= 3 && minX + 2 < bw) {
            const oxEnd = Math.min(bw - 3, minX + 1);
            for (let ox = Math.max(2, minX - 1); ox <= oxEnd; ox++) {
              borderEdge = Math.max(borderEdge, Math.abs(dsLum[row + ox + 2] - dsLum[row + ox - 2]));
            }
          }
          if (maxX >= 3 && maxX + 2 < bw) {
            const oxEnd = Math.min(bw - 3, maxX + 1);
            for (let ox = Math.max(2, maxX - 1); ox <= oxEnd; ox++) {
              borderEdge = Math.max(borderEdge, Math.abs(dsLum[row + ox + 2] - dsLum[row + ox - 2]));
            }
          }

          if (diff >= 9.5 || (borderEdge >= 10 && diff >= 4)) {
            extMaxY = y;
            misses = 0;
          } else {
            misses++;
            if (misses >= 2) break;
          }
        }
      }
      for (let y = minY; y <= extMaxY; y++) {
        const row = y * bw;
        for (let x = minX; x <= maxX; x++) photoBin[row + x] = 1;
      }
    } else if (seedCnt >= 36 && cbw >= 6 && cbh >= 6 && bboxArea <= maxBboxArea) {
      for (let k = 0; k < tail; k++) {
        const cur = queue[k];
        if (cleanSeeds[cur] !== 0) photoBin[cur] = 1;
      }
    }
  }

  const inpaintMask = new Uint8Array(n);
  let maskedCount = 0;
  for (let y = 0; y < bh; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(bh - 1, y + 1);
    for (let x = 0; x < bw; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(bw - 1, x + 1);
      let hit = 0;
      for (let ny = y0; ny <= y1 && !hit; ny++) {
        const row = ny * bw;
        for (let nx = x0; nx <= x1; nx++) {
          if (photoBin[row + nx] !== 0) {
            hit = 1;
            break;
          }
        }
      }
      inpaintMask[y * bw + x] = hit;
      maskedCount += hit;
    }
  }
  if (maskedCount * 4 > n * 3) {
    inpaintMask.fill(0);
  }

  const photoF32 = new Float32Array(n);
  for (let i = 0; i < n; i++) photoF32[i] = photoBin[i];
  const photoMask = boxBlurF323x3(photoF32, bw, bh, 2);
  return { inpaintMask, photoMask };
}

function buildSmartHdRescueMask(
  dsR: Uint8Array,
  dsG: Uint8Array,
  dsB: Uint8Array,
  inpaintMask: Uint8Array,
  bw: number,
  bh: number,
  radius: number,
): Uint8Array {
  const n = bw * bh;
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    lum[i] = 0.299 * dsR[i] + 0.587 * dsG[i] + 0.114 * dsB[i];
  }
  const rescue = new Uint8Array(n);
  const wm1 = bw - 1;
  const hm1 = bh - 1;
  for (let y = 0; y < bh; y++) {
    const ym = Math.max(0, y - 1) * bw;
    const y0 = y * bw;
    const yp = Math.min(hm1, y + 1) * bw;
    for (let x = 0; x < bw; x++) {
      const i = y0 + x;
      if (inpaintMask[i] !== 0) continue;
      // Gate shadow rescue across all channels jointly so dark ink under cyan glare
      // (where R < 42 while G,B >= 60) never rescues G/B into ink strokes.
      const minCh = Math.min(dsR[i], dsG[i], dsB[i]);
      const val = lum[i];
      if (minCh < 42 || val < 54) continue;
      const xm = Math.max(0, x - 1);
      const xp = Math.min(wm1, x + 1);
      const v0 = lum[ym + xm];
      const v1 = lum[ym + x];
      const v2 = lum[ym + xp];
      const v3 = lum[y0 + xm];
      const v5 = lum[y0 + xp];
      const v6 = lum[yp + xm];
      const v7 = lum[yp + x];
      const v8 = lum[yp + xp];
      const mean3 = (v0 + v1 + v2 + v3 + val + v5 + v6 + v7 + v8) / 9;
      const mn = Math.min(v0, v1, v2, v3, val, v5, v6, v7, v8);
      const mx = Math.max(v0, v1, v2, v3, val, v5, v6, v7, v8);
      if (mean3 - val <= 4 && mx - mn <= 38) {
        // The middle of a thick stroke can be flat across the entire 3x3 window.
        const across = Math.min(lum[y0 + Math.max(0, x - radius)], lum[y0 + Math.min(wm1, x + radius)]);
        const down = Math.min(lum[Math.max(0, y - radius) * bw + x], lum[Math.min(hm1, y + radius) * bw + x]);
        if (Math.max(across, down) - val <= 38) rescue[i] = 1;
      }
    }
  }
  return rescue;
}

function buildSmartHdBgChannel(
  ds: Uint8Array,
  inpaintMask: Uint8Array,
  rescueMask: Uint8Array,
  bw: number,
  bh: number,
  rText: number,
  tmp: Uint8Array,
  dq: Int32Array,
): Float32Array {
  const n = bw * bh;
  let hasMask = false;
  for (let i = 0; i < n; i++) {
    if (inpaintMask[i] !== 0) {
      hasMask = true;
      break;
    }
  }
  const srcForClose = hasMask ? fillMaskedFromBoundaryU8(ds, inpaintMask, bw, bh) : ds;
  const dilated = morphExtrema2d(srcForClose, bw, bh, rText, true, tmp, dq);
  const closed = morphExtrema2d(dilated, bw, bh, rText, false, tmp, dq);
  const bg = new Float32Array(n);
  for (let i = 0; i < n; i++) bg[i] = closed[i];

  // Concavity-aware shadow rescue tracks shadow wedges and sloped penumbras without lifting ink valleys.
  for (let i = 0; i < n; i++) {
    if (rescueMask[i] !== 0) {
      const val = ds[i];
      if (bg[i] - val > 14) {
        bg[i] = val;
      }
    }
  }

  if (hasMask) {
    fillMaskedFromBoundaryF32(bg, inpaintMask, bw, bh);
    const omega = 1.65;
    for (let it = 0; it < 40; it++) {
      for (let y = 0; y < bh; y++) {
        const row = y * bw;
        for (let x = 0; x < bw; x++) {
          const i = row + x;
          if (inpaintMask[i] === 0) continue;
          let s = 0;
          let c = 0;
          if (x > 0) {
            s += bg[i - 1];
            c++;
          }
          if (x + 1 < bw) {
            s += bg[i + 1];
            c++;
          }
          if (y > 0) {
            s += bg[i - bw];
            c++;
          }
          if (y + 1 < bh) {
            s += bg[i + bw];
            c++;
          }
          if (c > 0) {
            const avg = s / c;
            bg[i] = Math.max(20, Math.min(255, bg[i] + omega * (avg - bg[i])));
          }
        }
      }
    }
  }

  return n >= 9 ? edgePreserveSmooth3x3(bg, bw, bh, 2) : bg;
}

function evalLut257(lut: Float32Array, v: number, blackPt: number, whitePt: number): number {
  const t = Math.max(0, Math.min(1, (v - blackPt) / Math.max(1, whitePt - blackPt)));
  const idxF = t * 256;
  const i0 = Math.min(255, idxF | 0);
  const frac = idxF - i0;
  return 255 * (lut[i0] + (lut[i0 + 1] - lut[i0]) * frac);
}

function applyMaskedUnsharpMask(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  photoMask: SmartHdField,
  baseAmount: number,
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(rgba.length);
  out.set(rgba);
  if (baseAmount <= 0 || w < 3 || h < 3) return out;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const pm = sampleSmartHdField(photoMask, x, y);
      const amt = baseAmount * (1 - 0.7 * pm);
      const c = (y * w + x) * 4;
      const u = ((y - 1) * w + x) * 4;
      const d = ((y + 1) * w + x) * 4;
      const l = (y * w + (x - 1)) * 4;
      const r = (y * w + (x + 1)) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const blur = (rgba[c + ch] * 4 + rgba[u + ch] + rgba[d + ch] + rgba[l + ch] + rgba[r + ch]) * 0.125;
        out[c + ch] = clampByte(rgba[c + ch] + amt * (rgba[c + ch] - blur));
      }
    }
  }
  return out;
}

// Camera tone curves can darken ink more than paper. Compare the darkest
// neutral strokes at different paper levels after dividing out illumination.
function measureInkLift(
  rgba: Uint8ClampedArray, w: number, h: number, paperAt: (x: number, y: number) => number,
): Float32Array {
  const counts = new Uint32Array(16);
  const paperSum = new Float64Array(16);
  const hist = new Uint32Array(16 * 160);
  const step = Math.ceil(Math.max(w, h) / 384) || 1;
  let total = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      if (g > 163 || Math.max(r, g, b) - Math.min(r, g, b) > 24) continue;
      const paper = paperAt(x, y);
      if (paper < 96) continue;
      const ink = Math.floor(g * 250 / paper);
      if (ink >= 160) continue;
      const bin = paper >> 4;
      counts[bin]++;
      paperSum[bin] += paper;
      hist[bin * 160 + ink]++;
      total++;
    }
  }
  const lift = new Float32Array(256);
  const minCount = Math.max(32, total * 0.06);
  const levels = [];
  for (let bin = 0; bin < counts.length; bin++) {
    if (counts[bin] < minCount) continue;
    let rank = counts[bin] * 0.2;
    let ink = 0;
    while (ink < 159 && (rank -= hist[bin * 160 + ink]) > 0) ink++;
    levels.push({ paper: paperSum[bin] / counts[bin], ink });
  }
  if (levels.length < 2) return lift;
  const dark = levels[0], light = levels[levels.length - 1];
  const spread = light.paper - dark.paper;
  const delta = light.ink - dark.ink;
  if (spread < 18 || delta < 3 || delta > spread) return lift;
  for (let i = 0; i < 256; i++) {
    lift[i] = Math.min(delta, 24) * Math.max(0, Math.min(1, (light.paper - i) / spread));
  }
  return lift;
}

function inkCorrection(lift: Float32Array, paper: number, ink: number): number {
  return lift[paper | 0] * smoothstep(0, 32, ink) * (1 - smoothstep(145, 220, ink));
}

function applySmartHdPipeline(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray<ArrayBuffer> {
  const maxDim = Math.max(width, height);
  const scale = maxDim <= 256 || width < 8 || height < 8 ? 1 : Math.ceil(maxDim / 256);
  const bw = Math.ceil(width / scale);
  const bh = Math.ceil(height / scale);
  const dsLen = bw * bh;

  const dsR = new Uint8Array(dsLen);
  const dsG = new Uint8Array(dsLen);
  const dsB = new Uint8Array(dsLen);
  for (let by = 0; by < bh; by++) {
    const y0 = by * scale;
    const y1 = Math.min(height, y0 + scale);
    for (let bx = 0; bx < bw; bx++) {
      const x0 = bx * scale;
      const x1 = Math.min(width, x0 + scale);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const idx = (row + x) * 4;
          sr += rgba[idx];
          sg += rgba[idx + 1];
          sb += rgba[idx + 2];
          cnt++;
        }
      }
      const denom = Math.max(1, cnt);
      const bi = by * bw + bx;
      dsR[bi] = (sr / denom) | 0;
      dsG[bi] = (sg / denom) | 0;
      dsB[bi] = (sb / denom) | 0;
    }
  }

  const { inpaintMask, photoMask: photoMaskData } = detectSmartHdPhotoMasks(dsR, dsG, dsB, bw, bh);
  const rText = Math.max(3, Math.min(6, Math.floor(Math.min(bw, bh) / 36)));
  const rescueMask = buildSmartHdRescueMask(dsR, dsG, dsB, inpaintMask, bw, bh, rText);
  const tmp = new Uint8Array(dsLen);
  const dq = new Int32Array(Math.max(bw, bh));

  const bgR: SmartHdField = {
    data: buildSmartHdBgChannel(dsR, inpaintMask, rescueMask, bw, bh, rText, tmp, dq),
    w: bw,
    h: bh,
    scale,
  };
  const bgG: SmartHdField = {
    data: buildSmartHdBgChannel(dsG, inpaintMask, rescueMask, bw, bh, rText, tmp, dq),
    w: bw,
    h: bh,
    scale,
  };
  const bgB: SmartHdField = {
    data: buildSmartHdBgChannel(dsB, inpaintMask, rescueMask, bw, bh, rText, tmp, dq),
    w: bw,
    h: bh,
    scale,
  };
  const photoMask: SmartHdField = {
    data: photoMaskData,
    w: bw,
    h: bh,
    scale,
  };

  const lift = measureInkLift(rgba, width, height, (x, y) =>
    sampleSmartHdField(photoMask, x, y) < 0.1 ? sampleSmartHdField(bgG, x, y) : 0);
  const out = new Uint8ClampedArray(rgba.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (row + x) * 4;
      const rawR = rgba[idx];
      const rawG = rgba[idx + 1];
      const rawB = rgba[idx + 2];
      const br = Math.max(28, sampleSmartHdField(bgR, x, y));
      const bg = Math.max(28, sampleSmartHdField(bgG, x, y));
      const bb = Math.max(28, sampleSmartHdField(bgB, x, y));
      const pm = sampleSmartHdField(photoMask, x, y);

      let dr = 0;
      let dg = 0;
      let db = 0;
      if (pm < 0.995) {
        const nr = Math.max(0, Math.min(255, rawR * (250 / br)));
        const ng = Math.max(0, Math.min(255, rawG * (250 / bg)));
        const nb = Math.max(0, Math.min(255, rawB * (250 / bb)));
        const nMax = Math.max(nr, ng, nb);
        const nMin = Math.min(nr, ng, nb);
        const nChroma = nMax - nMin;

        // Gate ink chroma on subtractive (bg - raw) as well as raw/bg so ambient sky glare
        // and JPEG 4:2:0 chroma bleed keep shadowed black ink achromatic.
        const subR = Math.max(0, br - rawR);
        const subG = Math.max(0, bg - rawG);
        const subB = Math.max(0, bb - rawB);
        const subChroma = Math.max(subR, subG, subB) - Math.min(subR, subG, subB);
        const effChroma = Math.min(nChroma, subChroma * 1.35);
        const cMix = smoothstep(24, 68, effChroma);

        const bgLum = Math.max(28, 0.299 * br + 0.587 * bg + 0.114 * bb);
        const rawLum = 0.299 * rawR + 0.587 * rawG + 0.114 * rawB;
        const lumN = Math.max(0, Math.min(255, rawLum * (250 / bgLum)));
        const neutralN = 0.65 * lumN + 0.35 * nMin;
        const corrected = neutralN + inkCorrection(lift, bg, neutralN);
        const gNeutral = evalLut257(SMART_HD_NEUTRAL_LUT, corrected, 10, 240);

        if (cMix > 0.01) {
          let cr = evalLut257(SMART_HD_COLOR_LUT, nr, 4, 248);
          let cg = evalLut257(SMART_HD_COLOR_LUT, ng, 4, 248);
          let cb = evalLut257(SMART_HD_COLOR_LUT, nb, 4, 248);
          const dl = 0.299 * cr + 0.587 * cg + 0.114 * cb;
          const vib = 1 + 0.14 * cMix;
          cr = Math.max(0, Math.min(255, dl + (cr - dl) * vib));
          cg = Math.max(0, Math.min(255, dl + (cg - dl) * vib));
          cb = Math.max(0, Math.min(255, dl + (cb - dl) * vib));
          dr = gNeutral + (cr - gNeutral) * cMix;
          dg = gNeutral + (cg - gNeutral) * cMix;
          db = gNeutral + (cb - gNeutral) * cMix;
        } else {
          dr = gNeutral;
          dg = gNeutral;
          db = gNeutral;
        }

        const dl2 = 0.299 * dr + 0.587 * dg + 0.114 * db;
        const dChroma = Math.max(dr, dg, db) - Math.min(dr, dg, db);
        if (dl2 > 226 && dChroma < 28) {
          const wLift = smoothstep(226, 244, dl2) * (1 - smoothstep(12, 28, dChroma));
          dr += (255 - dr) * wLift;
          dg += (255 - dg) * wLift;
          db += (255 - db) * wLift;
        }
      }

      let fr = dr;
      let fg = dg;
      let fb = db;
      if (pm > 0.005) {
        let pr = rawR * (236 / br);
        let pg = rawG * (236 / bg);
        let pb = rawB * (236 / bb);
        const pMax = Math.max(pr, pg, pb);
        // Soft highlight roll-off prevents red-channel early clipping on warm skin tones.
        if (pMax > 235) {
          const over = pMax - 235;
          const target = 235 + 20 * (over / (over + 20));
          const s = target / pMax;
          pr *= s;
          pg *= s;
          pb *= s;
        }
        pr = evalLut257(SMART_HD_PHOTO_LUT, pr, 2, 253);
        pg = evalLut257(SMART_HD_PHOTO_LUT, pg, 2, 253);
        pb = evalLut257(SMART_HD_PHOTO_LUT, pb, 2, 253);
        const pl = 0.299 * pr + 0.587 * pg + 0.114 * pb;
        pr = Math.max(0, Math.min(255, pl + (pr - pl) * 1.06));
        pg = Math.max(0, Math.min(255, pl + (pg - pl) * 1.06));
        pb = Math.max(0, Math.min(255, pl + (pb - pl) * 1.06));
        if (pm >= 0.995) {
          fr = pr;
          fg = pg;
          fb = pb;
        } else {
          fr = dr * (1 - pm) + pr * pm;
          fg = dg * (1 - pm) + pg * pm;
          fb = db * (1 - pm) + pb * pm;
        }
      }

      out[idx] = clampByte(fr);
      out[idx + 1] = clampByte(fg);
      out[idx + 2] = clampByte(fb);
      out[idx + 3] = 255;
    }
  }

  return applyMaskedUnsharpMask(out, width, height, photoMask, 0.3);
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
  } else if (preset === 'smart_hd') {
    out = applySmartHdPipeline(rgba, width, height);
  } else if (preset === 'deshadow' || preset === 'ink_save') {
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
    const lift = preset === 'deshadow'
      ? measureInkLift(rgba, width, height, (x, y) => sampleBgField(bgG, x, y))
      : null;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const idx = i * 4;
        const sR = sampleBgField(bgR, x, y);
        const sG = sampleBgField(bgG, x, y);
        const sB = sampleBgField(bgB, x, y);

        let r: number;
        let g: number;
        let b: number;

        if (preset === 'ink_save') {
          const r0 = rgba[idx] * (246 / Math.max(52, sR));
          const g0 = rgba[idx + 1] * (246 / Math.max(52, sG));
          const b0 = rgba[idx + 2] * (246 / Math.max(52, sB));
          const gray = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0;
          const v = gray > 186 ? 255 : Math.max(54, Math.min(240, (gray - 120) * 1.1 + 128));
          r = v;
          g = v;
          b = v;
        } else {
          const r0 = rgba[idx] * (246 / Math.max(52, sR));
          const g0 = rgba[idx + 1] * (246 / Math.max(52, sG));
          const b0 = rgba[idx + 2] * (246 / Math.max(52, sB));
          const chroma = Math.max(r0, g0, b0) - Math.min(r0, g0, b0);
          const shift = lift ? inkCorrection(lift, sG, g0) * (1 - smoothstep(24, 48, chroma)) : 0;
          r = (r0 + shift - 128) * 1.14 + 132;
          g = (g0 + shift - 128) * 1.14 + 132;
          b = (b0 + shift - 128) * 1.14 + 132;
        }

        out[idx] = clampByte(r);
        out[idx + 1] = clampByte(g);
        out[idx + 2] = clampByte(b);
        out[idx + 3] = 255;
      }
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

/**
 * Picks an automatic initial filter preset from sampled interior pixels of a cropped quad.
 */
export function recommendFilterPreset(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  corners: Quad,
): FilterPreset {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return 'smart_hd';
  }

  const grid = 16;
  const fw = width - 1;
  const fh = height - 1;
  const [tl, tr, br, bl] = corners;
  const lumas: number[] = [];
  const chromas: number[] = [];
  const tileLumas: number[][] = Array.from({ length: 16 }, () => []);
  let brightNeutralCount = 0;

  for (let gy = 0; gy < grid; gy++) {
    const v = 0.08 + 0.84 * (gy / (grid - 1));
    const ty = Math.floor(gy / 4);
    for (let gx = 0; gx < grid; gx++) {
      const u = 0.08 + 0.84 * (gx / (grid - 1));
      const tx = Math.floor(gx / 4);
      const nx = (1 - v) * ((1 - u) * tl.x + u * tr.x) + v * ((1 - u) * bl.x + u * br.x);
      const ny = (1 - v) * ((1 - u) * tl.y + u * tr.y) + v * ((1 - u) * bl.y + u * br.y);
      const sx = Math.max(0, Math.min(fw, nx * fw));
      const sy = Math.max(0, Math.min(fh, ny * fh));

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = Math.min(fw, x0 + 1);
      const y1 = Math.min(fh, y0 + 1);
      const fx = sx - x0;
      const fy = sy - y0;

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;

      const r =
        (1 - fy) * ((1 - fx) * rgba[i00] + fx * rgba[i10]) +
        fy * ((1 - fx) * rgba[i01] + fx * rgba[i11]);
      const g =
        (1 - fy) * ((1 - fx) * rgba[i00 + 1] + fx * rgba[i10 + 1]) +
        fy * ((1 - fx) * rgba[i01 + 1] + fx * rgba[i11 + 1]);
      const b =
        (1 - fy) * ((1 - fx) * rgba[i00 + 2] + fx * rgba[i10 + 2]) +
        fy * ((1 - fx) * rgba[i01 + 2] + fx * rgba[i11 + 2]);

      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      lumas.push(luma);
      chromas.push(chroma);
      tileLumas[ty * 4 + tx].push(luma);
      if (luma >= 190 && chroma <= 26) brightNeutralCount++;
    }
  }

  lumas.sort((a, b) => a - b);
  chromas.sort((a, b) => a - b);
  const p25Luma = lumas[Math.floor(lumas.length * 0.25)];
  const p85Luma = lumas[Math.floor(lumas.length * 0.85)];
  const medianChroma = chromas[Math.floor(chromas.length * 0.5)];
  const brightNeutralFrac = brightNeutralCount / lumas.length;

  let minTileP80 = Infinity;
  let maxTileP80 = -Infinity;
  for (const tile of tileLumas) {
    tile.sort((a, b) => a - b);
    const p80 = tile[Math.floor(tile.length * 0.8)];
    if (p80 < minTileP80) minTileP80 = p80;
    if (p80 > maxTileP80) maxTileP80 = p80;
  }
  const illumSpread = maxTileP80 - minTileP80;

  if (p85Luma >= 240 && p25Luma >= 220 && illumSpread <= 18) {
    return 'original';
  }
  if (medianChroma >= 34 && brightNeutralFrac < 0.15 && !(p85Luma >= 180 && illumSpread >= 55)) {
    return 'enhance';
  }
  return 'smart_hd';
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
