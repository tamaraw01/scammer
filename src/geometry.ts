import type { Point, Quad, Rotation } from './types';

export type EdgeIndex = 0 | 1 | 2 | 3;

export const DETECTION_MAX_DIM = 256;

export function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export function createInsetQuad(margin = 0.06): Quad {
  const m = Math.min(Math.max(margin, 0), 0.4);
  return [
    { x: m, y: m },
    { x: 1 - m, y: m },
    { x: 1 - m, y: 1 - m },
    { x: m, y: 1 - m },
  ];
}

// Sort arbitrarily ordered corners into clockwise [TL, TR, BR, BL] via centroid angle.
export function orderCorners(points: Point[]): Quad {
  if (points.length !== 4) {
    throw new Error('orderCorners requires exactly 4 points');
  }
  const clamped = points.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) }));
  const cx = clamped.reduce((s, p) => s + p.x, 0) / 4;
  const cy = clamped.reduce((s, p) => s + p.y, 0) / 4;

  const sorted = [...clamped].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  );

  let tlIndex = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const sum = sorted[i].x + sorted[i].y;
    if (sum < minSum) {
      minSum = sum;
      tlIndex = i;
    }
  }

  return [
    sorted[tlIndex],
    sorted[(tlIndex + 1) % 4],
    sorted[(tlIndex + 2) % 4],
    sorted[(tlIndex + 3) % 4],
  ];
}

function signedQuadArea(q: Quad): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

function quadArea(q: Quad): number {
  return Math.abs(signedQuadArea(q));
}

function isValidCropEdgeQuad(q: Quad, edgeIndex: EdgeIndex, minSpan = 0.04): boolean {
  if (signedQuadArea(q) < 0.0025) return false;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross <= 1e-6) return false;
    if (Math.hypot(b.x - a.x, b.y - a.y) < minSpan) return false;
  }

  const c = q[(edgeIndex + 2) % 4];
  const d = q[(edgeIndex + 3) % 4];
  const oppLen = Math.hypot(d.x - c.x, d.y - c.y);
  if (oppLen < minSpan) return false;

  const a = q[edgeIndex];
  const b = q[(edgeIndex + 1) % 4];
  const distA = ((d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x)) / oppLen;
  const distB = ((d.x - c.x) * (b.y - c.y) - (d.y - c.y) * (b.x - c.x)) / oppLen;
  return distA >= minSpan && distB >= minSpan;
}

export function translateQuadEdge(
  quad: Quad,
  edgeIndex: EdgeIndex,
  deltaX: number,
  deltaY: number,
  aspectRatio = 1,
): Quad {
  const clone = quad.map((p) => ({ ...p })) as Quad;
  const iA = edgeIndex;
  const iB = (edgeIndex + 1) % 4;
  const A = clone[iA];
  const B = clone[iB];
  const aspect = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;

  const ex = (B.x - A.x) * aspect;
  const ey = B.y - A.y;
  const len = Math.hypot(ex, ey);
  if (len < 1e-6) return clone;

  const nx = -ey / len;
  const ny = ex / len;
  let t = deltaX * aspect * nx + deltaY * ny;
  const stepX = nx / aspect;
  const stepY = ny;

  let tMin = -Infinity;
  let tMax = Infinity;
  const clampAxis = (val: number, step: number) => {
    if (Math.abs(step) <= 1e-9) return;
    const a = (0 - val) / step;
    const b = (1 - val) / step;
    tMin = Math.max(tMin, Math.min(a, b));
    tMax = Math.min(tMax, Math.max(a, b));
  };

  clampAxis(A.x, stepX);
  clampAxis(A.y, stepY);
  clampAxis(B.x, stepX);
  clampAxis(B.y, stepY);

  if (tMin > tMax) {
    t = 0;
  } else {
    t = Math.min(Math.max(t, tMin), tMax);
  }

  const buildCandidate = (scalar: number): Quad => {
    const next = clone.map((p) => ({ ...p })) as Quad;
    next[iA] = {
      x: clamp01(A.x + scalar * stepX),
      y: clamp01(A.y + scalar * stepY),
    };
    next[iB] = {
      x: clamp01(B.x + scalar * stepX),
      y: clamp01(B.y + scalar * stepY),
    };
    return next;
  };

  const cand = buildCandidate(t);
  if (!isValidCropEdgeQuad(clone, edgeIndex) || isValidCropEdgeQuad(cand, edgeIndex)) {
    return cand;
  }

  let lo = 0;
  let hi = t;
  for (let iter = 0; iter < 18; iter++) {
    const mid = (lo + hi) * 0.5;
    if (isValidCropEdgeQuad(buildCandidate(mid), edgeIndex)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return buildCandidate(lo);
}

interface GradField {
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
}

interface EdgePixel {
  x: number;
  y: number;
  ux: number;
  uy: number;
  mag: number;
}

interface FittedLine {
  nx: number;
  ny: number;
  d: number;
  midX: number;
  midY: number;
  strength: number;
}

function modInt(a: number, m: number): number {
  return ((a % m) + m) % m;
}

function lumaRgb(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const INV_SQRT3 = 1 / Math.sqrt(3);

function rgbDist(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dr * dr + dg * dg + db * db) * INV_SQRT3;
}

interface BorderSubstrate {
  borderRgb: [number, number, number];
  borderLuma: number;
  uniformPaperPerimeter: boolean;
}

function sampleBilinear(buf: Float32Array, w: number, h: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(w - 1, x));
  const cy = Math.max(0, Math.min(h - 1, y));
  const x0 = Math.min(w - 1, Math.floor(cx));
  const y0 = Math.min(h - 1, Math.floor(cy));
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const v00 = buf[y0 * w + x0];
  const v10 = buf[y0 * w + x1];
  const v01 = buf[y1 * w + x0];
  const v11 = buf[y1 * w + x1];
  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

function downsampleAreaRgb(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  sw: number,
  sh: number,
): [Float32Array, Float32Array, Float32Array] {
  const len = sw * sh;
  const r = new Float32Array(len);
  const g = new Float32Array(len);
  const b = new Float32Array(len);

  if (sw === srcW && sh === srcH) {
    for (let i = 0; i < len; i++) {
      const p = i * 4;
      r[i] = rgba[p];
      g[i] = rgba[p + 1];
      b[i] = rgba[p + 2];
    }
    return [r, g, b];
  }

  for (let y = 0; y < sh; y++) {
    const sy0 = Math.floor((y * srcH) / sh);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.floor(((y + 1) * srcH) / sh)));
    for (let x = 0; x < sw; x++) {
      const sx0 = Math.floor((x * srcW) / sw);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.floor(((x + 1) * srcW) / sw)));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const row = sy * srcW;
        for (let sx = sx0; sx < sx1; sx++) {
          const p = (row + sx) * 4;
          sr += rgba[p];
          sg += rgba[p + 1];
          sb += rgba[p + 2];
          cnt++;
        }
      }
      const inv = 1 / cnt;
      const idx = y * sw + x;
      r[idx] = sr * inv;
      g[idx] = sg * inv;
      b[idx] = sb * inv;
    }
  }
  return [r, g, b];
}

function blurSeparable3x3(src: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const wm1 = w - 1;
  const hm1 = h - 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < wm1 ? x + 1 : wm1;
      tmp[row + x] = (src[row + xm] + 2 * src[row + x] + src[row + xp]) * 0.25;
    }
  }
  for (let y = 0; y < h; y++) {
    const ym = (y > 0 ? y - 1 : 0) * w;
    const y0 = y * w;
    const yp = (y < hm1 ? y + 1 : hm1) * w;
    for (let x = 0; x < w; x++) {
      out[y0 + x] = (tmp[ym + x] + 2 * tmp[y0 + x] + tmp[yp + x]) * 0.25;
    }
  }
  return out;
}

function morph1dPass(src: Float32Array, w: number, h: number, radius: number, isDilate: boolean): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const wm1 = w - 1;
  const hm1 = h - 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(wm1, x + radius);
      let acc = src[row + x0];
      if (isDilate) {
        for (let nx = x0 + 1; nx <= x1; nx++) {
          if (src[row + nx] > acc) acc = src[row + nx];
        }
      } else {
        for (let nx = x0 + 1; nx <= x1; nx++) {
          if (src[row + nx] < acc) acc = src[row + nx];
        }
      }
      tmp[row + x] = acc;
    }
  }

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(hm1, y + radius);
    for (let x = 0; x < w; x++) {
      let acc = tmp[y0 * w + x];
      if (isDilate) {
        for (let ny = y0 + 1; ny <= y1; ny++) {
          const v = tmp[ny * w + x];
          if (v > acc) acc = v;
        }
      } else {
        for (let ny = y0 + 1; ny <= y1; ny++) {
          const v = tmp[ny * w + x];
          if (v < acc) acc = v;
        }
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

function morphCloseRgb(
  rgb: [Float32Array, Float32Array, Float32Array],
  w: number,
  h: number,
  r: number,
): [Float32Array, Float32Array, Float32Array] {
  return [
    morph1dPass(morph1dPass(rgb[0], w, h, r, true), w, h, r, false),
    morph1dPass(morph1dPass(rgb[1], w, h, r, true), w, h, r, false),
    morph1dPass(morph1dPass(rgb[2], w, h, r, true), w, h, r, false),
  ];
}

function morphOpenRgb(
  rgb: [Float32Array, Float32Array, Float32Array],
  w: number,
  h: number,
  r: number,
): [Float32Array, Float32Array, Float32Array] {
  return [
    morph1dPass(morph1dPass(rgb[0], w, h, r, false), w, h, r, true),
    morph1dPass(morph1dPass(rgb[1], w, h, r, false), w, h, r, true),
    morph1dPass(morph1dPass(rgb[2], w, h, r, false), w, h, r, true),
  ];
}

function computeColorGradient(
  rgb: [Float32Array, Float32Array, Float32Array],
  sw: number,
  sh: number,
  logLut: Float32Array,
): GradField {
  const len = sw * sh;
  const f0 = new Float32Array(len);
  const f1 = new Float32Array(len);
  const f2 = new Float32Array(len);
  const f3 = new Float32Array(len);

  for (let i = 0; i < len; i++) {
    const r = rgb[0][i];
    const g = rgb[1][i];
    const b = rgb[2][i];
    const luma = lumaRgb(r, g, b);
    f0[i] = luma;
    f1[i] = logLut[Math.floor(Math.max(0, Math.min(255, luma)))];
    f2[i] = 0.9 * (r - g);
    f3[i] = 0.9 * (0.5 * (r + g) - b);
  }

  const gx = new Float32Array(len);
  const gy = new Float32Array(len);
  const mag = new Float32Array(len);
  const fields = [f0, f1, f2, f3];

  for (let y = 1; y < sh - 1; y++) {
    const rm = (y - 1) * sw;
    const r0 = y * sw;
    const rp = (y + 1) * sw;
    for (let x = 1; x < sw - 1; x++) {
      let bestSq = -1;
      let bestGx = 0;
      let bestGy = 0;
      for (const f of fields) {
        const tl = f[rm + x - 1];
        const tc = f[rm + x];
        const tr = f[rm + x + 1];
        const ml = f[r0 + x - 1];
        const mr = f[r0 + x + 1];
        const bl = f[rp + x - 1];
        const bc = f[rp + x];
        const br = f[rp + x + 1];
        const fgx = -tl + tr - 2 * ml + 2 * mr - bl + br;
        const fgy = -tl - 2 * tc - tr + bl + 2 * bc + br;
        const sq = fgx * fgx + fgy * fgy;
        if (sq > bestSq) {
          bestSq = sq;
          bestGx = fgx;
          bestGy = fgy;
        }
      }
      const idx = r0 + x;
      gx[idx] = bestGx;
      gy[idx] = bestGy;
      mag[idx] = Math.sqrt(Math.max(0, bestSq));
    }
  }

  return { gx, gy, mag };
}

function extractHysteresisEdges(grad: GradField, sw: number, sh: number): EdgePixel[] {
  const len = sw * sh;
  const nms = new Float32Array(len);
  let maxNms = 0;
  let interiorCount = 0;

  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const idx = y * sw + x;
      const m = grad.mag[idx];
      interiorCount++;
      if (m <= 1e-4) continue;

      const gx = grad.gx[idx];
      const gy = grad.gy[idx];
      const ax = Math.abs(gx);
      const ay = Math.abs(gy);
      let m1: number;
      let m2: number;
      if (ay <= 0.41421357 * ax) {
        m1 = grad.mag[idx - 1];
        m2 = grad.mag[idx + 1];
      } else if (ay >= 2.4142135 * ax) {
        m1 = grad.mag[(y - 1) * sw + x];
        m2 = grad.mag[(y + 1) * sw + x];
      } else if (gx * gy >= 0) {
        m1 = grad.mag[(y - 1) * sw + (x - 1)];
        m2 = grad.mag[(y + 1) * sw + (x + 1)];
      } else {
        m1 = grad.mag[(y - 1) * sw + (x + 1)];
        m2 = grad.mag[(y + 1) * sw + (x - 1)];
      }
      if (m >= m1 && m >= m2) {
        nms[idx] = m;
        if (m > maxNms) maxNms = m;
      }
    }
  }

  if (interiorCount === 0 || maxNms < 16) return [];

  const BINS = 512;
  const hist = new Uint32Array(BINS);
  const scale = (BINS - 1) / maxNms;
  for (let y = 1; y < sh - 1; y++) {
    const row = y * sw;
    for (let x = 1; x < sw - 1; x++) {
      const bin = Math.min(BINS - 1, Math.floor(nms[row + x] * scale));
      hist[bin]++;
    }
  }

  const target = Math.ceil(interiorCount * 0.995);
  let cum = 0;
  let p995Bin = BINS - 1;
  for (let b = 0; b < BINS; b++) {
    cum += hist[b];
    if (cum >= target) {
      p995Bin = b;
      break;
    }
  }
  const p995 = (p995Bin + 0.5) * (maxNms / (BINS - 1));
  if (p995 < 16) return [];

  const high = Math.max(22, Math.min(92, 0.22 * p995));
  const low = Math.max(12, 0.45 * high);

  const visited = new Uint8Array(len);
  const stack: number[] = [];
  for (let y = 1; y < sh - 1; y++) {
    const row = y * sw;
    for (let x = 1; x < sw - 1; x++) {
      const idx = row + x;
      if (nms[idx] >= high) {
        visited[idx] = 1;
        stack.push(x, y);
      }
    }
  }

  while (stack.length > 0) {
    const y = stack.pop()!;
    const x = stack.pop()!;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny <= 0 || ny >= sh - 1) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx <= 0 || nx >= sw - 1) continue;
        const nidx = ny * sw + nx;
        if (!visited[nidx] && nms[nidx] >= low) {
          visited[nidx] = 1;
          stack.push(nx, ny);
        }
      }
    }
  }

  const edges: EdgePixel[] = [];
  for (let y = 1; y < sh - 1; y++) {
    const row = y * sw;
    for (let x = 1; x < sw - 1; x++) {
      const idx = row + x;
      if (visited[idx]) {
        const m = grad.mag[idx];
        if (m > 1e-4) {
          const inv = 1 / m;
          edges.push({ x, y, ux: grad.gx[idx] * inv, uy: grad.gy[idx] * inv, mag: m });
        }
      }
    }
  }
  return edges;
}

function canonicalizeLine(nx: number, ny: number, d: number): { nx: number; ny: number; d: number } {
  const norm = Math.hypot(nx, ny);
  if (norm > 1e-8) {
    nx /= norm;
    ny /= norm;
    d /= norm;
  }
  if (nx < -1e-6 || (Math.abs(nx) <= 1e-6 && ny < 0)) {
    nx = -nx;
    ny = -ny;
    d = -d;
  }
  return { nx, ny, d };
}

function fitTlsLine(pts: Array<[number, number, number]>, fallbackNx: number, fallbackNy: number): FittedLine | null {
  if (pts.length < 2) return null;
  let sumW = 0;
  let sumX = 0;
  let sumY = 0;
  for (const [x, y, w] of pts) {
    sumW += w;
    sumX += w * x;
    sumY += w * y;
  }
  if (sumW <= 1e-6) return null;
  const mx = sumX / sumW;
  const my = sumY / sumW;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const [x, y, w] of pts) {
    const dx = x - mx;
    const dy = y - my;
    sxx += w * dx * dx;
    syy += w * dy * dy;
    sxy += w * dx * dy;
  }

  let nx0: number;
  let ny0: number;
  if (Math.abs(sxx - syy) < 1e-9 && Math.abs(sxy) < 1e-9) {
    nx0 = fallbackNx;
    ny0 = fallbackNy;
  } else {
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    nx0 = -Math.sin(theta);
    ny0 = Math.cos(theta);
  }
  const canon = canonicalizeLine(nx0, ny0, nx0 * mx + ny0 * my);
  return { ...canon, midX: mx, midY: my, strength: sumW };
}

function extractHoughLines(edges: EdgePixel[], sw: number, sh: number): FittedLine[] {
  if (edges.length < 16) return [];

  const N_THETA = 180;
  const cosT = new Float32Array(N_THETA);
  const sinT = new Float32Array(N_THETA);
  for (let t = 0; t < N_THETA; t++) {
    const rad = (t * Math.PI) / 180;
    cosT[t] = Math.cos(rad);
    sinT[t] = Math.sin(rad);
  }

  const cx = (sw - 1) * 0.5;
  const cy = (sh - 1) * 0.5;
  const rhoMax = Math.ceil(Math.hypot(sw, sh) * 0.5) + 2;
  const nRho = 2 * rhoMax + 1;
  const acc = new Float32Array(N_THETA * nRho);

  for (const ep of edges) {
    let ang = Math.atan2(ep.uy, ep.ux);
    if (ang < 0) ang += Math.PI;
    const t0 = modInt(Math.round(ang * (180 / Math.PI)), N_THETA);
    const w = 0.5 + 0.5 * (ep.mag / (ep.mag + 60));
    const dx = ep.x - cx;
    const dy = ep.y - cy;
    for (let dt = -8; dt <= 8; dt++) {
      const tw = 1 - Math.abs(dt) / 10;
      const t = modInt(t0 + dt, N_THETA);
      const rho = dx * cosT[t] + dy * sinT[t];
      const rIdx = Math.max(0, Math.min(nRho - 1, Math.round(rho) + rhoMax));
      acc[t * nRho + rIdx] += w * tw;
    }
  }

  const minDim = Math.min(sw, sh);
  const maxDim = Math.max(sw, sh);
  const minVotes = Math.max(14, minDim * 0.11);
  const rawPeaks: Array<{ v: number; t: number; rho: number }> = [];

  for (let t = 0; t < N_THETA; t++) {
    const row = t * nRho;
    for (let r = 0; r < nRho; r++) {
      const v = acc[row + r];
      if (v < minVotes) continue;
      let isMax = true;
      for (let dt = -1; dt <= 1 && isMax; dt++) {
        const ttRaw = t + dt;
        const wrapped = ttRaw < 0 || ttRaw >= N_THETA;
        const tt = modInt(ttRaw, N_THETA);
        const rCenter = wrapped ? nRho - 1 - r : r;
        for (let dr = -1; dr <= 1; dr++) {
          if (dt === 0 && dr === 0) continue;
          const rr = rCenter + dr;
          if (rr >= 0 && rr < nRho && acc[tt * nRho + rr] > v) {
            isMax = false;
            break;
          }
        }
      }
      if (isMax) {
        rawPeaks.push({ v, t, rho: r - rhoMax });
      }
    }
  }

  rawPeaks.sort((a, b) => b.v - a.v);
  const suppressRho = Math.max(6, Math.min(12, Math.floor(minDim / 24)));
  const peaks: Array<{ v: number; t: number; rho: number }> = [];
  for (const pk of rawPeaks) {
    const suppressed = peaks.some((p) => {
      const dtRaw = Math.abs(pk.t - p.t);
      const dt = dtRaw > 90 ? 180 - dtRaw : dtRaw;
      const pRhoCmp = dtRaw > 90 ? -p.rho : p.rho;
      return dt <= 6 && Math.abs(pk.rho - pRhoCmp) <= suppressRho;
    });
    if (!suppressed) {
      peaks.push(pk);
      if (peaks.length >= 12) break;
    }
  }

  const maxGap = Math.max(14, 0.08 * maxDim);
  const minSpan = 0.12 * minDim;
  const lines: FittedLine[] = [];

  for (const pk of peaks) {
    const nx0 = cosT[pk.t];
    const ny0 = sinT[pk.t];
    const d0 = nx0 * cx + ny0 * cy + pk.rho;
    const tx0 = -ny0;
    const ty0 = nx0;

    const inliers: Array<[number, number, number, number]> = [];
    for (const ep of edges) {
      if (Math.abs(nx0 * ep.x + ny0 * ep.y - d0) <= 2.8 && Math.abs(ep.ux * nx0 + ep.uy * ny0) >= 0.9) {
        const s = ep.x * tx0 + ep.y * ty0;
        const w = 0.5 + 0.5 * (ep.mag / (ep.mag + 60));
        inliers.push([s, ep.x, ep.y, w]);
      }
    }
    if (inliers.length < 10) continue;
    inliers.sort((a, b) => a[0] - b[0]);

    let bestStart = 0;
    let bestEnd = 0;
    let bestW = 0;
    let curStart = 0;
    let curW = inliers[0][3];

    for (let i = 1; i < inliers.length; i++) {
      if (inliers[i][0] - inliers[i - 1][0] > maxGap) {
        if (curW > bestW) {
          bestW = curW;
          bestStart = curStart;
          bestEnd = i;
        }
        curStart = i;
        curW = inliers[i][3];
      } else {
        curW += inliers[i][3];
      }
    }
    if (curW > bestW) {
      bestStart = curStart;
      bestEnd = inliers.length;
    }

    const cluster = inliers.slice(bestStart, bestEnd);
    const span = cluster.length >= 2 ? cluster[cluster.length - 1][0] - cluster[0][0] : 0;
    if (cluster.length < 10 || span < minSpan) continue;

    const line = fitTlsLine(
      cluster.map(([, x, y, w]) => [x, y, w]),
      nx0,
      ny0,
    );
    if (line) lines.push(line);
  }
  return lines;
}

function intersectLines(a: FittedLine, b: FittedLine): [number, number] | null {
  const det = a.nx * b.ny - a.ny * b.nx;
  if (Math.abs(det) < 1e-5) return null;
  const x = (a.d * b.ny - a.ny * b.d) / det;
  const y = (a.nx * b.d - a.d * b.nx) / det;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

function lineAcuteAngleDeg(a: FittedLine, b: FittedLine): number {
  const dot = Math.max(0, Math.min(1, Math.abs(a.nx * b.nx + a.ny * b.ny)));
  return Math.acos(dot) * (180 / Math.PI);
}

function isValidDocumentQuadPx(q: Quad, sw: number, sh: number): boolean {
  const area = quadArea(q);
  if (area < 0.08 || area > 0.985) return false;

  const fw = sw - 1;
  const fh = sh - 1;
  const px: Array<[number, number]> = [
    [q[0].x * fw, q[0].y * fh],
    [q[1].x * fw, q[1].y * fh],
    [q[2].x * fw, q[2].y * fh],
    [q[3].x * fw, q[3].y * fh],
  ];

  for (let i = 0; i < 4; i++) {
    const a = px[i];
    const b = px[(i + 1) % 4];
    const c = px[(i + 2) % 4];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cross <= 1e-3) return false;
  }

  const edges = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const a = px[i];
    const b = px[(i + 1) % 4];
    edges[i] = Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const minEdge = Math.min(...edges);
  if (minEdge < 0.1 * Math.min(sw, sh)) return false;

  if (Math.max(edges[0], edges[2]) / Math.min(edges[0], edges[2]) > 2.4) return false;
  if (Math.max(edges[1], edges[3]) / Math.min(edges[1], edges[3]) > 2.4) return false;

  const avgW = 0.5 * (edges[0] + edges[2]);
  const avgH = 0.5 * (edges[1] + edges[3]);
  if (Math.max(avgW, avgH) / Math.min(avgW, avgH) > 4.5) return false;

  for (let i = 0; i < 4; i++) {
    const prev = px[(i + 3) % 4];
    const cur = px[i];
    const next = px[(i + 1) % 4];
    const v1x = prev[0] - cur[0];
    const v1y = prev[1] - cur[1];
    const v2x = next[0] - cur[0];
    const v2y = next[1] - cur[1];
    const len = Math.max(1e-6, Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y));
    const cosAng = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / len));
    const angDeg = Math.acos(cosAng) * (180 / Math.PI);
    if (angDeg < 42 || angDeg > 138) return false;
  }

  return true;
}

function pushQuadFromPx(pts: Array<[number, number]>, sw: number, sh: number, out: Quad[]): void {
  const fw = sw - 1;
  const fh = sh - 1;
  const marginX = 0.03 * sw;
  const marginY = 0.03 * sh;
  for (const [x, y] of pts) {
    if (x < -marginX || x > fw + marginX || y < -marginY || y > fh + marginY) return;
  }
  const norm: Point[] = pts.map(([x, y]) => ({
    x: Math.max(0, Math.min(fw, x)) / fw,
    y: Math.max(0, Math.min(fh, y)) / fh,
  }));
  const ordered = orderCorners(norm);
  if (isValidDocumentQuadPx(ordered, sw, sh)) {
    out.push(ordered);
  }
}

function generateHoughCandidates(edgeSets: EdgePixel[][], sw: number, sh: number, candidates: Quad[]): void {
  const pooled: FittedLine[] = [];
  for (const edges of edgeSets) {
    pooled.push(...extractHoughLines(edges, sw, sh));
  }
  if (pooled.length < 2) return;

  pooled.sort((a, b) => b.strength - a.strength);
  const lines: FittedLine[] = [];
  for (const cand of pooled) {
    const dup = lines.some((k) => {
      if (lineAcuteAngleDeg(k, cand) >= 3.5) return false;
      const d1 = Math.abs(k.nx * cand.midX + k.ny * cand.midY - k.d);
      const d2 = Math.abs(cand.nx * k.midX + cand.ny * k.midY - cand.d);
      return 0.5 * (d1 + d2) < 4.5;
    });
    if (!dup) {
      lines.push(cand);
      if (lines.length >= 20) break;
    }
  }

  const realCount = lines.length;
  const fw = sw - 1;
  const fh = sh - 1;
  const frameSpecs: Array<[number, number, number, number, number, number]> = [
    [1, 0, 0, 0, fh * 0.5, fh * 0.5],
    [1, 0, fw, fw, fh * 0.5, fh * 0.5],
    [0, 1, 0, fw * 0.5, 0, fw * 0.5],
    [0, 1, fh, fw * 0.5, fh, fw * 0.5],
  ];
  for (const [nx, ny, d, midX, midY, strength] of frameSpecs) {
    const canon = canonicalizeLine(nx, ny, d);
    lines.push({ ...canon, midX, midY, strength });
  }

  const minSep = 0.1 * Math.min(sw, sh);
  const pairAvgNormal = (aIdx: number, bIdx: number): [number, number] => {
    const la = lines[aIdx];
    let lbNx = lines[bIdx].nx;
    let lbNy = lines[bIdx].ny;
    if (la.nx * lbNx + la.ny * lbNy < 0) {
      lbNx = -lbNx;
      lbNy = -lbNy;
    }
    const ax = la.nx + lbNx;
    const ay = la.ny + lbNy;
    const alen = Math.max(1e-6, Math.hypot(ax, ay));
    return [ax / alen, ay / alen];
  };

  const realPairs: Array<{ strength: number; i: number; j: number }> = [];
  for (let i = 0; i < realCount; i++) {
    for (let j = i + 1; j < realCount; j++) {
      if (lineAcuteAngleDeg(lines[i], lines[j]) > 36) continue;
      const [anx, any] = pairAvgNormal(i, j);
      const sep = Math.abs((lines[j].midX - lines[i].midX) * anx + (lines[j].midY - lines[i].midY) * any);
      if (sep >= minSep) {
        realPairs.push({ strength: lines[i].strength + lines[j].strength, i, j });
      }
    }
  }
  realPairs.sort((a, b) => b.strength - a.strength);
  if (realPairs.length > 24) realPairs.length = 24;

  // Pair top real lines with near-parallel image boundaries for 1- or 2-edge clipped docs.
  const framePairs: Array<{ strength: number; i: number; j: number }> = [];
  const topReal = Math.min(12, realCount);
  for (let i = 0; i < topReal; i++) {
    for (let j = realCount; j < lines.length; j++) {
      if (lineAcuteAngleDeg(lines[i], lines[j]) > 18) continue;
      const [anx, any] = pairAvgNormal(i, j);
      const sep = Math.abs((lines[j].midX - lines[i].midX) * anx + (lines[j].midY - lines[i].midY) * any);
      if (sep >= minSep) {
        framePairs.push({ strength: lines[i].strength, i, j });
      }
    }
  }
  framePairs.sort((a, b) => b.strength - a.strength);
  if (framePairs.length > 12) framePairs.length = 12;

  const emitPairQuad = (a1: number, b1: number, a2: number, b2: number): void => {
    if (a1 === a2 || a1 === b2 || b1 === a2 || b1 === b2) return;
    const n1 = pairAvgNormal(a1, b1);
    const n2 = pairAvgNormal(a2, b2);
    if (Math.abs(n1[0] * n2[0] + n1[1] * n2[1]) > Math.SQRT1_2) return;
    const c0 = intersectLines(lines[a1], lines[a2]);
    const c1 = intersectLines(lines[a1], lines[b2]);
    const c2 = intersectLines(lines[b1], lines[b2]);
    const c3 = intersectLines(lines[b1], lines[a2]);
    if (c0 && c1 && c2 && c3) {
      pushQuadFromPx([c0, c1, c2, c3], sw, sh, candidates);
    }
  };

  for (let p1 = 0; p1 < realPairs.length; p1++) {
    const { i: a1, j: b1 } = realPairs[p1];
    for (let p2 = p1 + 1; p2 < realPairs.length; p2++) {
      emitPairQuad(a1, b1, realPairs[p2].i, realPairs[p2].j);
    }
    for (const fp of framePairs) {
      emitPairQuad(a1, b1, fp.i, fp.j);
    }
  }
  for (let p1 = 0; p1 < framePairs.length; p1++) {
    const { i: a1, j: b1 } = framePairs[p1];
    for (let p2 = p1 + 1; p2 < framePairs.length; p2++) {
      emitPairQuad(a1, b1, framePairs[p2].i, framePairs[p2].j);
    }
  }
}

function histogramMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const hist = new Uint32Array(256);
  for (const v of values) {
    const bin = Math.max(0, Math.min(255, Math.round(v)));
    hist[bin]++;
  }
  const mid = Math.ceil(values.length / 2);
  let cum = 0;
  for (let b = 0; b < 256; b++) {
    cum += hist[b];
    if (cum >= mid) return b;
  }
  return 0;
}

function otsuThreshold(values: Float32Array): { thresh: number; meanLo: number; meanHi: number } {
  if (values.length === 0) return { thresh: 0, meanLo: 0, meanHi: 0 };
  const hist = new Uint32Array(256);
  for (let i = 0; i < values.length; i++) {
    const bin = Math.max(0, Math.min(255, Math.round(values[i])));
    hist[bin]++;
  }
  const total = values.length;
  let sumAll = 0;
  for (let b = 0; b < 256; b++) sumAll += b * hist[b];

  let wBg = 0;
  let sumBg = 0;
  let bestVar = -1;
  let bestT = 0;
  let bestMeanLo = 0;
  let bestMeanHi = 0;

  for (let t = 0; t < 255; t++) {
    wBg += hist[t];
    if (wBg <= 0) continue;
    const wFg = total - wBg;
    if (wFg <= 0) break;
    sumBg += t * hist[t];
    const mBg = sumBg / wBg;
    const mFg = (sumAll - sumBg) / wFg;
    const diff = mBg - mFg;
    const between = wBg * wFg * diff * diff;
    if (between > bestVar) {
      bestVar = between;
      bestT = t;
      bestMeanLo = mBg;
      bestMeanHi = mFg;
    }
  }
  return { thresh: bestT + 0.5, meanLo: bestMeanLo, meanHi: bestMeanHi };
}

function convexHullPx(points: Array<[number, number]>): Array<[number, number]> {
  if (points.length < 3) return points.slice();
  const sorted = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const pts: Array<[number, number]> = [];
  for (const p of sorted) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.abs(prev[0] - p[0]) >= 1e-4 || Math.abs(prev[1] - p[1]) >= 1e-4) {
      pts.push(p);
    }
  }
  if (pts.length < 3) return pts;

  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: Array<[number, number]> = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Array<[number, number]> = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function simplifyHullToQuad(hull: Array<[number, number]>): Array<[number, number]> | null {
  if (hull.length < 4) return null;
  const pts = hull.slice();
  while (pts.length > 4) {
    const n = pts.length;
    let minIdx = 0;
    let minArea = Infinity;
    for (let i = 0; i < n; i++) {
      const prev = pts[(i + n - 1) % n];
      const cur = pts[i];
      const next = pts[(i + 1) % n];
      const area = Math.abs((cur[0] - prev[0]) * (next[1] - prev[1]) - (cur[1] - prev[1]) * (next[0] - prev[0]));
      if (area < minArea) {
        minArea = area;
        minIdx = i;
      }
    }
    pts.splice(minIdx, 1);
  }
  return pts;
}

function deriveHullChainQuads(hull: Array<[number, number]>, sw: number, sh: number, candidates: Quad[]): void {
  const m = hull.length;
  if (m < 4) return;

  const dirs: Array<[number, number]> = [];
  const lens: number[] = [];
  for (let i = 0; i < m; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % m];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    dirs.push([dx / len, dy / len]);
    lens.push(len);
  }

  const cos14 = Math.cos((14 * Math.PI) / 180);
  const cos22 = Math.cos((22 * Math.PI) / 180);

  let splitStart = 0;
  for (let i = 0; i < m; i++) {
    const prev = (i + m - 1) % m;
    if (dirs[prev][0] * dirs[i][0] + dirs[prev][1] * dirs[i][1] < cos14) {
      splitStart = i;
      break;
    }
  }

  const chains: Array<{ len: number; line: FittedLine }> = [];
  let idx = 0;
  while (idx < m) {
    const startE = (splitStart + idx) % m;
    const startDir = dirs[startE];
    let totalLen = lens[startE];
    const nextPt = hull[(startE + 1) % m];
    const pts: Array<[number, number, number]> = [
      [hull[startE][0], hull[startE][1], lens[startE]],
      [nextPt[0], nextPt[1], lens[startE]],
    ];
    let prevE = startE;
    idx++;
    while (idx < m) {
      const curE = (splitStart + idx) % m;
      const stepDot = dirs[prevE][0] * dirs[curE][0] + dirs[prevE][1] * dirs[curE][1];
      const spanDot = startDir[0] * dirs[curE][0] + startDir[1] * dirs[curE][1];
      if (stepDot < cos14 || spanDot < cos22) break;
      const epEnd = hull[(curE + 1) % m];
      pts.push([epEnd[0], epEnd[1], lens[curE]]);
      totalLen += lens[curE];
      prevE = curE;
      idx++;
    }
    const line = fitTlsLine(pts, -startDir[1], startDir[0]);
    if (line) chains.push({ len: totalLen, line });
  }

  if (chains.length < 4) return;
  const ranked = chains.map((c, i) => ({ i, len: c.len })).sort((a, b) => b.len - a.len);
  const top4 = ranked.slice(0, 4).map((x) => x.i).sort((a, b) => a - b);

  const l0 = chains[top4[0]].line;
  const l1 = chains[top4[1]].line;
  const l2 = chains[top4[2]].line;
  const l3 = chains[top4[3]].line;
  const c0 = intersectLines(l0, l1);
  const c1 = intersectLines(l1, l2);
  const c2 = intersectLines(l2, l3);
  const c3 = intersectLines(l3, l0);
  if (c0 && c1 && c2 && c3) {
    pushQuadFromPx([c0, c1, c2, c3], sw, sh, candidates);
  }

  if (ranked.length >= 5) {
    const top6 = ranked.slice(0, 6).map((x) => chains[x.i].line);
    const pairs: Array<[number, number]> = [];
    for (let i = 0; i < top6.length; i++) {
      for (let j = i + 1; j < top6.length; j++) {
        if (lineAcuteAngleDeg(top6[i], top6[j]) <= 38) pairs.push([i, j]);
      }
    }
    for (let p1 = 0; p1 < pairs.length; p1++) {
      const [a1, b1] = pairs[p1];
      for (let p2 = p1 + 1; p2 < pairs.length; p2++) {
        const [a2, b2] = pairs[p2];
        if (a1 === a2 || a1 === b2 || b1 === a2 || b1 === b2) continue;
        const p0 = intersectLines(top6[a1], top6[a2]);
        const q1 = intersectLines(top6[a1], top6[b2]);
        const p2pt = intersectLines(top6[b1], top6[b2]);
        const p3 = intersectLines(top6[b1], top6[a2]);
        if (p0 && q1 && p2pt && p3) {
          pushQuadFromPx([p0, q1, p2pt, p3], sw, sh, candidates);
        }
      }
    }
  }
}

function generateContourCandidates(
  closedRgb: [Float32Array, Float32Array, Float32Array],
  closedLuma: Float32Array,
  openedLuma: Float32Array,
  sw: number,
  sh: number,
  candidates: Quad[],
): void {
  const len = sw * sh;
  const ring = Math.max(2, Math.floor(Math.min(sw, sh) / 40));
  const br: number[] = [];
  const bg: number[] = [];
  const bb: number[] = [];
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      if (x < ring || x >= sw - ring || y < ring || y >= sh - ring) {
        const i = y * sw + x;
        br.push(closedRgb[0][i]);
        bg.push(closedRgb[1][i]);
        bb.push(closedRgb[2][i]);
      }
    }
  }
  const medR = histogramMedian(br);
  const medG = histogramMedian(bg);
  const medB = histogramMedian(bb);

  const masks: Uint8Array[] = [];
  const colorDist = new Float32Array(len);
  const medRgb: [number, number, number] = [medR, medG, medB];
  for (let i = 0; i < len; i++) {
    colorDist[i] = rgbDist([closedRgb[0][i], closedRgb[1][i], closedRgb[2][i]], medRgb);
  }
  const distOtsu = otsuThreshold(colorDist);
  if (distOtsu.thresh >= 14) {
    const m = new Uint8Array(len);
    for (let i = 0; i < len; i++) m[i] = colorDist[i] >= distOtsu.thresh ? 1 : 0;
    masks.push(m);
    if (distOtsu.thresh >= 36) {
      const tLow = Math.max(20, Math.min(48, distOtsu.thresh * 0.35));
      const mLow = new Uint8Array(len);
      for (let i = 0; i < len; i++) mLow[i] = colorDist[i] >= tLow ? 1 : 0;
      masks.push(mLow);
    }
  }

  const brightOtsu = otsuThreshold(closedLuma);
  if (Math.abs(brightOtsu.meanHi - brightOtsu.meanLo) >= 18) {
    const m = new Uint8Array(len);
    for (let i = 0; i < len; i++) m[i] = closedLuma[i] >= brightOtsu.thresh ? 1 : 0;
    masks.push(m);
  }

  const darkOtsu = otsuThreshold(openedLuma);
  if (Math.abs(darkOtsu.meanHi - darkOtsu.meanLo) >= 18) {
    const m = new Uint8Array(len);
    for (let i = 0; i < len; i++) m[i] = openedLuma[i] <= darkOtsu.thresh ? 1 : 0;
    masks.push(m);
  }

  const totalPx = len;
  const visited = new Uint8Array(len);
  const queue = new Int32Array(len);

  for (const mask of masks) {
    visited.fill(0);
    const comps: Array<{ score: number; boundary: Array<[number, number]> }> = [];

    for (let sy = 0; sy < sh; sy++) {
      for (let sx = 0; sx < sw; sx++) {
        const sidx = sy * sw + sx;
        if (!mask[sidx] || visited[sidx]) continue;
        visited[sidx] = 1;
        let head = 0;
        let tail = 0;
        queue[tail++] = sidx;

        let sumX = 0;
        let sumY = 0;
        let topHits = 0;
        let botHits = 0;
        let leftHits = 0;
        let rightHits = 0;
        const boundary: Array<[number, number]> = [];

        while (head < tail) {
          const cur = queue[head++];
          const cy = Math.floor(cur / sw);
          const cx = cur - cy * sw;
          sumX += cx;
          sumY += cy;
          if (cy === 0) topHits++;
          if (cy === sh - 1) botHits++;
          if (cx === 0) leftHits++;
          if (cx === sw - 1) rightHits++;

          let isBoundary = cx === 0 || cx === sw - 1 || cy === 0 || cy === sh - 1;
          if (cx > 0) {
            const n = cur - 1;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (cx + 1 < sw) {
            const n = cur + 1;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (cy > 0) {
            const n = cur - sw;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (cy + 1 < sh) {
            const n = cur + sw;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) {
              visited[n] = 1;
              queue[tail++] = n;
            }
          }
          if (isBoundary) boundary.push([cx, cy]);
        }

        const areaFrac = tail / totalPx;
        if (areaFrac < 0.075 || areaFrac > 0.975 || boundary.length < 8) continue;

        const covs = [topHits / sw, botHits / sw, leftHits / sh, rightHits / sh];
        const gt50 = covs.filter((c) => c > 0.5).length;
        const gt40 = covs.filter((c) => c > 0.4).length;
        if ((gt50 >= 3 && areaFrac > 0.7) || gt40 === 4) continue;

        const mx = sumX / (tail * sw);
        const my = sumY / (tail * sh);
        const distCenter = Math.min(1, Math.hypot(mx - 0.5, my - 0.5) / Math.SQRT1_2);
        comps.push({ score: tail * (1 - 0.4 * distCenter), boundary });
      }
    }

    comps.sort((a, b) => b.score - a.score);
    for (const comp of comps.slice(0, 2)) {
      const hull = convexHullPx(comp.boundary);
      if (hull.length < 4) continue;
      const simple = simplifyHullToQuad(hull);
      if (simple) pushQuadFromPx(simple, sw, sh, candidates);
      deriveHullChainQuads(hull, sw, sh, candidates);
    }
  }
}

function analyzeBorderSubstrate(
  sharpRgb: [Float32Array, Float32Array, Float32Array],
  sw: number,
  sh: number,
): BorderSubstrate {
  const inset = 2;
  const ring = Math.max(3, Math.floor(Math.min(sw, sh) / 48));
  const xEnd = Math.max(inset, sw - inset);
  const yEnd = Math.max(inset, sh - inset);
  const strips: Array<[number, number, number, number]> = [
    [inset, inset, xEnd, Math.min(sh, inset + ring)],
    [inset, Math.max(0, sh - inset - ring), xEnd, yEnd],
    [inset, inset, Math.min(sw, inset + ring), yEnd],
    [Math.max(0, sw - inset - ring), inset, xEnd, yEnd],
  ];

  const sideRgb: Array<[number, number, number]> = [];
  const allR: number[] = [];
  const allG: number[] = [];
  const allB: number[] = [];
  let maxSideMad = 0;

  for (const [sx0, sy0, sx1, sy1] of strips) {
    const sr: number[] = [];
    const sg: number[] = [];
    const sb: number[] = [];
    const sl: number[] = [];
    for (let y = sy0; y < sy1; y++) {
      const row = y * sw;
      for (let x = sx0; x < sx1; x++) {
        const i = row + x;
        const r = sharpRgb[0][i];
        const g = sharpRgb[1][i];
        const b = sharpRgb[2][i];
        sr.push(r);
        sg.push(g);
        sb.push(b);
        sl.push(lumaRgb(r, g, b));
        allR.push(r);
        allG.push(g);
        allB.push(b);
      }
    }
    sideRgb.push([histogramMedian(sr), histogramMedian(sg), histogramMedian(sb)]);
    const medL = histogramMedian(sl);
    for (let i = 0; i < sl.length; i++) sl[i] = Math.abs(sl[i] - medL);
    maxSideMad = Math.max(maxSideMad, histogramMedian(sl));
  }

  const br = histogramMedian(allR);
  const bg = histogramMedian(allG);
  const bb = histogramMedian(allB);
  const borderLuma = lumaRgb(br, bg, bb);

  let sideSpread = 0;
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      sideSpread = Math.max(
        sideSpread,
        Math.abs(sideRgb[i][0] - sideRgb[j][0]),
        Math.abs(sideRgb[i][1] - sideRgb[j][1]),
        Math.abs(sideRgb[i][2] - sideRgb[j][2]),
      );
    }
  }

  return {
    borderRgb: [br, bg, bb],
    borderLuma,
    uniformPaperPerimeter: borderLuma >= 190 && maxSideMad <= 14 && sideSpread <= 28,
  };
}

function isFullBleedDocument(
  substrate: BorderSubstrate,
  sharpRgb: [Float32Array, Float32Array, Float32Array],
  sw: number,
  sh: number,
): boolean {
  if (!substrate.uniformPaperPerimeter) return false;
  const x0 = Math.max(1, Math.min(Math.max(1, sw - 2), Math.floor(sw * 0.06)));
  const x1 = Math.max(x0 + 1, Math.min(sw - 1, Math.ceil(sw * 0.94)));
  const y0 = Math.max(1, Math.min(Math.max(1, sh - 2), Math.floor(sh * 0.06)));
  const y1 = Math.max(y0 + 1, Math.min(sh - 1, Math.ceil(sh * 0.94)));

  let total = 0;
  let paper = 0;
  let ink = 0;
  for (let y = y0; y < y1; y += 2) {
    const row = y * sw;
    for (let x = x0; x < x1; x += 2) {
      const i = row + x;
      const px: [number, number, number] = [sharpRgb[0][i], sharpRgb[1][i], sharpRgb[2][i]];
      if (rgbDist(px, substrate.borderRgb) <= 34) paper++;
      if (lumaRgb(px[0], px[1], px[2]) < substrate.borderLuma - 36) ink++;
      total++;
    }
  }
  if (total === 0) return false;
  return paper / total >= 0.4 && ink / total >= 0.004;
}

function evaluateStepView(
  rgb: [Float32Array, Float32Array, Float32Array],
  sharpGrad: GradField,
  sw: number,
  sh: number,
  px: Array<[number, number]>,
  edgeParts: number[],
  borderClippedSide: boolean[],
  logLut: Float32Array,
): number {
  const SAMPLES = 24;
  const clippedCount = borderClippedSide.filter(Boolean).length;
  if (clippedCount >= 3) return 0;

  const fw = sw - 1;
  const fh = sh - 1;
  const stepNear = new Float32Array(4 * SAMPLES * 4);
  const stepFar = new Float32Array(4 * SAMPLES * 4);
  const validStep = new Uint8Array(4 * SAMPLES);
  const vMean = [0, 0, 0, 0];
  const sumIn = [0, 0, 0];
  const sumOut = [0, 0, 0];
  let validCnt = 0;

  const sideTx = [0, 0, 0, 0];
  const sideTy = [0, 0, 0, 0];
  const sideNx = [0, 0, 0, 0];
  const sideNy = [0, 0, 0, 0];

  for (let e = 0; e < 4; e++) {
    const a = px[e];
    const b = px[(e + 1) % 4];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const tx = dx / len;
    const ty = dy / len;
    const nx = ty;
    const ny = -tx;
    sideTx[e] = tx;
    sideTy[e] = ty;
    sideNx[e] = nx;
    sideNy[e] = ny;
    if (borderClippedSide[e]) continue;

    for (let s = 0; s < SAMPLES; s++) {
      const t = 0.08 + 0.84 * (s / (SAMPLES - 1));
      const pxs = a[0] + dx * t;
      const pys = a[1] + dy * t;
      const outX = Math.max(0, Math.min(fw, pxs + nx * 5));
      const outY = Math.max(0, Math.min(fh, pys + ny * 5));
      if (Math.hypot(outX - pxs, outY - pys) < 1.5) continue;
      const inX = Math.max(0, Math.min(fw, pxs - nx * 5));
      const inY = Math.max(0, Math.min(fh, pys - ny * 5));
      const farX = Math.max(0, Math.min(fw, pxs + nx * 11));
      const farY = Math.max(0, Math.min(fh, pys + ny * 11));

      const ri = sampleBilinear(rgb[0], sw, sh, inX, inY);
      const gi = sampleBilinear(rgb[1], sw, sh, inX, inY);
      const bi = sampleBilinear(rgb[2], sw, sh, inX, inY);
      const ro = sampleBilinear(rgb[0], sw, sh, outX, outY);
      const go = sampleBilinear(rgb[1], sw, sh, outX, outY);
      const bo = sampleBilinear(rgb[2], sw, sh, outX, outY);
      const rf = sampleBilinear(rgb[0], sw, sh, farX, farY);
      const gf = sampleBilinear(rgb[1], sw, sh, farX, farY);
      const bf = sampleBilinear(rgb[2], sw, sh, farX, farY);
      const li = logLut[Math.floor(Math.max(0, Math.min(255, lumaRgb(ri, gi, bi))))];
      const lo = logLut[Math.floor(Math.max(0, Math.min(255, lumaRgb(ro, go, bo))))];
      const lf = logLut[Math.floor(Math.max(0, Math.min(255, lumaRgb(rf, gf, bf))))];

      const k = e * SAMPLES + s;
      const off = k * 4;
      const v0 = ri - ro;
      const v1 = gi - go;
      const v2 = bi - bo;
      const v3 = li - lo;
      stepNear[off] = v0;
      stepNear[off + 1] = v1;
      stepNear[off + 2] = v2;
      stepNear[off + 3] = v3;
      stepFar[off] = ri - rf;
      stepFar[off + 1] = gi - gf;
      stepFar[off + 2] = bi - bf;
      stepFar[off + 3] = li - lf;
      validStep[k] = 1;
      vMean[0] += v0;
      vMean[1] += v1;
      vMean[2] += v2;
      vMean[3] += v3;
      sumIn[0] += ri;
      sumIn[1] += gi;
      sumIn[2] += bi;
      sumOut[0] += ro;
      sumOut[1] += go;
      sumOut[2] += bo;
      validCnt++;
    }
  }

  if (validCnt < 16) return 0;
  const invCnt = 1 / validCnt;
  const inMean: [number, number, number] = [sumIn[0] * invCnt, sumIn[1] * invCnt, sumIn[2] * invCnt];
  const outMean: [number, number, number] = [sumOut[0] * invCnt, sumOut[1] * invCnt, sumOut[2] * invCnt];
  if (clippedCount > 0 && rgbDist(inMean, outMean) < 18) return 0;

  vMean[0] *= invCnt;
  vMean[1] *= invCnt;
  vMean[2] *= invCnt;
  vMean[3] *= invCnt;
  const uNormSq = vMean[0] * vMean[0] + vMean[1] * vMean[1] + vMean[2] * vMean[2] + vMean[3] * vMean[3];
  if (uNormSq < 1e-4) return 0;
  const uInv = 1 / Math.sqrt(uNormSq);
  const uMean = [vMean[0] * uInv, vMean[1] * uInv, vMean[2] * uInv, vMean[3] * uInv];

  const sideScores = [0, 0, 0, 0];
  let stepSumAll = 0;
  let stepCntAll = 0;
  let minVisibleSide = Number.POSITIVE_INFINITY;

  for (let e = 0; e < 4; e++) {
    if (borderClippedSide[e]) {
      const a = px[e];
      const b = px[(e + 1) % 4];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const nx = sideNx[e];
      const ny = sideNy[e];
      let matchCnt = 0;
      for (let s = 0; s < SAMPLES; s++) {
        const t = 0.08 + 0.84 * (s / (SAMPLES - 1));
        const inX = Math.max(0, Math.min(fw, a[0] + dx * t - nx * 4));
        const inY = Math.max(0, Math.min(fh, a[1] + dy * t - ny * 4));
        const sample: [number, number, number] = [
          sampleBilinear(rgb[0], sw, sh, inX, inY),
          sampleBilinear(rgb[1], sw, sh, inX, inY),
          sampleBilinear(rgb[2], sw, sh, inX, inY),
        ];
        if (rgbDist(sample, inMean) < rgbDist(sample, outMean) * 0.85) matchCnt++;
      }
      const docMatch = matchCnt / SAMPLES;
      if (docMatch < 0.65) return 0;
      sideScores[e] = Math.min(0.45, 0.48 * docMatch);
      continue;
    }

    let stepSum = 0;
    let stepCnt = 0;
    for (let s = 0; s < SAMPLES; s++) {
      const k = e * SAMPLES + s;
      if (!validStep[k]) continue;
      const off = k * 4;
      const dotN =
        stepNear[off] * uMean[0] +
        stepNear[off + 1] * uMean[1] +
        stepNear[off + 2] * uMean[2] +
        stepNear[off + 3] * uMean[3];
      const dotF =
        stepFar[off] * uMean[0] +
        stepFar[off + 1] * uMean[1] +
        stepFar[off + 2] * uMean[2] +
        stepFar[off + 3] * uMean[3];
      const projN = Math.max(0, dotN) * 0.5;
      const projF = Math.max(0, dotF) * 0.5;
      const proj = 0.2 * projN + 0.8 * Math.min(projN, projF);
      stepSum += proj / (proj + 26);
      stepCnt++;
    }
    const meanStepE = stepCnt > 0 ? stepSum / stepCnt : 0;
    stepSumAll += stepSum;
    stepCntAll += stepCnt;
    const sideE = edgeParts[e] * (0.15 + 0.85 * meanStepE);
    if (sideE < minVisibleSide) minVisibleSide = sideE;
    sideScores[e] = sideE;
  }

  const meanStepAll = stepCntAll > 0 ? stepSumAll / stepCntAll : 0;
  if (clippedCount === 0) {
    if (minVisibleSide < 0.14 || meanStepAll < 0.18) return 0;
  } else if (minVisibleSide < 0.24 || meanStepAll < 0.22) {
    return 0;
  }

  const sorted = sideScores.slice().sort((a, b) => a - b);
  const minSide = sorted[0];
  const secondMinSide = sorted[1];
  const meanSide = (sideScores[0] + sideScores[1] + sideScores[2] + sideScores[3]) * 0.25;
  const boundaryScore = 0.5 * meanSide + 0.35 * minSide + 0.15 * secondMinSide;

  let tSum = 0;
  const fwM2 = sw - 2;
  const fhM2 = sh - 2;

  for (let e = 0; e < 4; e++) {
    if (borderClippedSide[e]) continue;
    const a = px[e];
    const b = px[(e + 1) % 4];
    const tx = sideTx[e];
    const ty = sideTy[e];
    const nx = sideNx[e];
    const ny = sideNy[e];

    for (const [base, dirSign] of [
      [a, -1],
      [b, 1],
    ] as const) {
      let extSum = 0;
      let extCnt = 0;
      for (const stepPx of [5, 10, 15]) {
        const ex = base[0] + dirSign * stepPx * tx;
        const ey = base[1] + dirSign * stepPx * ty;
        if (ex < 1.5 || ex > fwM2 || ey < 1.5 || ey > fhM2) continue;
        const outX = Math.max(0, Math.min(fw, ex + nx * 5));
        const outY = Math.max(0, Math.min(fh, ey + ny * 5));
        if (Math.hypot(outX - ex, outY - ey) < 1.5) continue;
        const inX = Math.max(0, Math.min(fw, ex - nx * 5));
        const inY = Math.max(0, Math.min(fh, ey - ny * 5));

        let bestAligned = 0;
        for (let off = -2; off <= 2; off++) {
          const sx = Math.round(ex + nx * off);
          const sy = Math.round(ey + ny * off);
          if (sx < 1 || sx >= sw - 1 || sy < 1 || sy >= sh - 1) continue;
          const idx = sy * sw + sx;
          const m = sharpGrad.mag[idx];
          if (m <= 1e-4) continue;
          const proj = Math.abs(sharpGrad.gx[idx] * nx + sharpGrad.gy[idx] * ny);
          const dirCos = proj / m;
          if (dirCos >= 0.72) {
            const aligned = proj * dirCos;
            if (aligned > bestAligned) bestAligned = aligned;
          }
        }
        const alignExt = bestAligned / (bestAligned + 32);

        const ri = sampleBilinear(rgb[0], sw, sh, inX, inY);
        const gi = sampleBilinear(rgb[1], sw, sh, inX, inY);
        const bi = sampleBilinear(rgb[2], sw, sh, inX, inY);
        const ro = sampleBilinear(rgb[0], sw, sh, outX, outY);
        const go = sampleBilinear(rgb[1], sw, sh, outX, outY);
        const bo = sampleBilinear(rgb[2], sw, sh, outX, outY);
        const li = logLut[Math.floor(Math.max(0, Math.min(255, lumaRgb(ri, gi, bi))))];
        const lo = logLut[Math.floor(Math.max(0, Math.min(255, lumaRgb(ro, go, bo))))];
        const dot =
          (ri - ro) * uMean[0] +
          (gi - go) * uMean[1] +
          (bi - bo) * uMean[2] +
          (li - lo) * uMean[3];
        const proj = Math.max(0, dot) * 0.5;
        const stepExt = proj / (proj + 26);

        extSum += alignExt * stepExt;
        extCnt++;
      }
      if (extCnt >= 2) {
        const avgExt = extSum / extCnt;
        if (avgExt > 0.28) tSum += avgExt - 0.28;
      }
    }
  }

  const tPenalty = Math.min(0.3, tSum * 0.14);
  return Math.max(0, boundaryScore - tPenalty);
}

function scoreQuad(
  q: Quad,
  sharpGrad: GradField,
  sharpRgb: [Float32Array, Float32Array, Float32Array],
  closedRgb: [Float32Array, Float32Array, Float32Array],
  openedRgb: [Float32Array, Float32Array, Float32Array],
  closedLuma: Float32Array,
  substrate: BorderSubstrate,
  sw: number,
  sh: number,
  logLut: Float32Array,
): number {
  const SAMPLES = 24;
  const fw = sw - 1;
  const fh = sh - 1;
  const px: Array<[number, number]> = [
    [q[0].x * fw, q[0].y * fh],
    [q[1].x * fw, q[1].y * fh],
    [q[2].x * fw, q[2].y * fh],
    [q[3].x * fw, q[3].y * fh],
  ];

  const area = quadArea(q);
  if (substrate.uniformPaperPerimeter && area < 0.88) {
    const interior: Array<{ luma: number; rgb: [number, number, number] }> = [];
    for (let gy = 0; gy < 5; gy++) {
      const v = 0.2 + 0.15 * gy;
      for (let gx = 0; gx < 5; gx++) {
        const u = 0.2 + 0.15 * gx;
        const sx = Math.max(
          0,
          Math.min(fw, (1 - v) * ((1 - u) * px[0][0] + u * px[1][0]) + v * ((1 - u) * px[3][0] + u * px[2][0])),
        );
        const sy = Math.max(
          0,
          Math.min(fh, (1 - v) * ((1 - u) * px[0][1] + u * px[1][1]) + v * ((1 - u) * px[3][1] + u * px[2][1])),
        );
        const r = sampleBilinear(closedRgb[0], sw, sh, sx, sy);
        const g = sampleBilinear(closedRgb[1], sw, sh, sx, sy);
        const b = sampleBilinear(closedRgb[2], sw, sh, sx, sy);
        interior.push({ luma: lumaRgb(r, g, b), rgb: [r, g, b] });
      }
    }
    interior.sort((a, b) => a.luma - b.luma);
    const upper = interior[Math.floor((interior.length * 2) / 3)];
    if (upper.luma <= substrate.borderLuma + 6 && rgbDist(upper.rgb, substrate.borderRgb) < 42) {
      return 0;
    }

    const minX = Math.min(px[0][0], px[1][0], px[2][0], px[3][0]);
    const maxX = Math.max(px[0][0], px[1][0], px[2][0], px[3][0]);
    const minY = Math.min(px[0][1], px[1][1], px[2][1], px[3][1]);
    const maxY = Math.max(px[0][1], px[1][1], px[2][1], px[3][1]);
    const pad = 3;
    const gap = 4;
    const xEnd = Math.max(pad, sw - pad);
    const yEnd = Math.max(pad, sh - pad);
    const qx0 = Math.max(pad, Math.min(xEnd, Math.floor(minX)));
    const qx1 = Math.max(qx0, Math.min(xEnd, Math.ceil(maxX)));
    const qy0 = Math.max(pad, Math.min(yEnd, Math.floor(minY)));
    const qy1 = Math.max(qy0, Math.min(yEnd, Math.ceil(maxY)));

    const extBoxes: Array<[number, number, number, number]> = [
      [pad, pad, xEnd, Math.max(0, qy0 - gap)],
      [pad, Math.min(yEnd, qy1 + gap), xEnd, yEnd],
      [pad, qy0, Math.max(0, qx0 - gap), qy1],
      [Math.min(xEnd, qx1 + gap), qy0, xEnd, qy1],
    ];
    let regionsWithText = 0;
    let totalStrokes = 0;
    let totalSampled = 0;
    for (const [rx0, ry0, rx1, ry1] of extBoxes) {
      if (rx1 < rx0 + 8 || ry1 < ry0 + 8) continue;
      let sampled = 0;
      let strokes = 0;
      for (let y = ry0; y < ry1; y += 2) {
        const row = y * sw;
        for (let x = rx0; x < rx1; x += 2) {
          const i = row + x;
          const sl = lumaRgb(sharpRgb[0][i], sharpRgb[1][i], sharpRgb[2][i]);
          if (sl < substrate.borderLuma - 45 && (closedLuma[i] >= substrate.borderLuma - 65 || closedLuma[i] - sl >= 35)) {
            strokes++;
          }
          sampled++;
        }
      }
      if (sampled > 0) {
        totalSampled += sampled;
        totalStrokes += strokes;
        if (strokes >= 6 && strokes / sampled >= 0.006) regionsWithText++;
      }
    }
    if (regionsWithText >= 2 || (totalStrokes >= 25 && totalSampled > 0 && totalStrokes / totalSampled >= 0.012)) {
      return 0;
    }
  }

  const edgeParts = [0, 0, 0, 0];
  const borderClipped = [false, false, false, false];

  for (let e = 0; e < 4; e++) {
    const a = px[e];
    const b = px[(e + 1) % 4];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const nx = dy / len;
    const ny = -dx / len;

    let alignSum = 0;
    let hitSum = 0;
    let borderCnt = 0;

    for (let s = 0; s < SAMPLES; s++) {
      const t = 0.08 + 0.84 * (s / (SAMPLES - 1));
      const pxs = a[0] + dx * t;
      const pys = a[1] + dy * t;
      if (pxs <= 1.5 || pxs >= fw - 1.5 || pys <= 1.5 || pys >= fh - 1.5) borderCnt++;
      let bestAligned = 0;
      for (let off = -2; off <= 2; off++) {
        const sx = Math.round(pxs + nx * off);
        const sy = Math.round(pys + ny * off);
        if (sx < 1 || sx >= sw - 1 || sy < 1 || sy >= sh - 1) continue;
        const idx = sy * sw + sx;
        const m = sharpGrad.mag[idx];
        if (m <= 1e-4) continue;
        const proj = Math.abs(sharpGrad.gx[idx] * nx + sharpGrad.gy[idx] * ny);
        const dirCos = proj / m;
        if (dirCos >= 0.72) {
          const aligned = proj * dirCos;
          if (aligned > bestAligned) bestAligned = aligned;
        }
      }
      alignSum += bestAligned / (bestAligned + 32);
      if (bestAligned >= 20) hitSum++;
    }

    edgeParts[e] = 0.65 * (alignSum / SAMPLES) + 0.35 * (hitSum / SAMPLES);
    borderClipped[e] = borderCnt / SAMPLES > 0.6;
  }

  const closedBase = evaluateStepView(closedRgb, sharpGrad, sw, sh, px, edgeParts, borderClipped, logLut);
  const openedBase = evaluateStepView(openedRgb, sharpGrad, sw, sh, px, edgeParts, borderClipped, logLut);
  const base = Math.max(closedBase, openedBase);
  if (base <= 0) return 0;

  const areaMod = Math.sqrt(Math.sqrt(area));
  let angleExcess = 0;
  for (let i = 0; i < 4; i++) {
    const prev = px[(i + 3) % 4];
    const cur = px[i];
    const next = px[(i + 1) % 4];
    const v1x = prev[0] - cur[0];
    const v1y = prev[1] - cur[1];
    const v2x = next[0] - cur[0];
    const v2y = next[1] - cur[1];
    const len = Math.max(1e-6, Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y));
    const cosAng = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / len));
    const angDeg = Math.acos(cosAng) * (180 / Math.PI);
    const dev = Math.abs(angDeg - 90) - 22;
    if (dev > 0) angleExcess += dev / 90;
  }
  const angleMod = Math.max(0.65, 1 - 0.14 * angleExcess);
  const cx = (q[0].x + q[1].x + q[2].x + q[3].x) * 0.25;
  const cy = (q[0].y + q[1].y + q[2].y + q[3].y) * 0.25;
  const centerMod = 1 - 0.12 * Math.hypot(cx - 0.5, cy - 0.5);

  return base * areaMod * angleMod * centerMod;
}

function refineQuadEdges(q: Quad, sharpGrad: GradField, sw: number, sh: number): Quad | null {
  const SAMPLES = 28;
  const fw = sw - 1;
  const fh = sh - 1;
  const px: Array<[number, number]> = [
    [q[0].x * fw, q[0].y * fh],
    [q[1].x * fw, q[1].y * fh],
    [q[2].x * fw, q[2].y * fh],
    [q[3].x * fw, q[3].y * fh],
  ];

  const refinedLines: FittedLine[] = [];
  for (let e = 0; e < 4; e++) {
    const a = px[e];
    const b = px[(e + 1) % 4];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const nx = dy / len;
    const ny = -dx / len;
    const canon = canonicalizeLine(nx, ny, nx * a[0] + ny * a[1]);
    const fallbackLine: FittedLine = {
      ...canon,
      midX: 0.5 * (a[0] + b[0]),
      midY: 0.5 * (a[1] + b[1]),
      strength: 1,
    };

    let borderCnt = 0;
    for (let s = 0; s < SAMPLES; s++) {
      const t = 0.1 + 0.8 * (s / (SAMPLES - 1));
      const pxs = a[0] + dx * t;
      const pys = a[1] + dy * t;
      if (pxs <= 1.5 || pxs >= fw - 1.5 || pys <= 1.5 || pys >= fh - 1.5) borderCnt++;
    }
    if (borderCnt / SAMPLES > 0.6) {
      refinedLines.push(fallbackLine);
      continue;
    }

    const snaps: Array<[number, number, number, number]> = [];
    for (let s = 0; s < SAMPLES; s++) {
      const t = 0.1 + 0.8 * (s / (SAMPLES - 1));
      const pxs = a[0] + dx * t;
      const pys = a[1] + dy * t;
      let bestD = 0;
      let bestProj = 0;
      let bestX = pxs;
      let bestY = pys;
      for (let stepI = -8; stepI <= 8; stepI++) {
        const dOff = stepI * 0.5;
        const sx = pxs + nx * dOff;
        const sy = pys + ny * dOff;
        if (sx < 1 || sx > sw - 2 || sy < 1 || sy > sh - 2) continue;
        const gx = sampleBilinear(sharpGrad.gx, sw, sh, sx, sy);
        const gy = sampleBilinear(sharpGrad.gy, sw, sh, sx, sy);
        const m = Math.hypot(gx, gy);
        if (m <= 1e-4) continue;
        const proj = Math.abs(gx * nx + gy * ny);
        const dirCos = proj / m;
        if (dirCos >= 0.75 && proj >= 18 && proj > bestProj) {
          bestProj = proj;
          bestD = dOff;
          bestX = sx;
          bestY = sy;
        }
      }
      if (bestProj > 0) snaps.push([bestD, bestX, bestY, bestProj]);
    }

    if (snaps.length < 10) {
      refinedLines.push(fallbackLine);
      continue;
    }
    const ds = snaps.map((s) => s[0]).sort((u, v) => u - v);
    const medD = ds[Math.floor(ds.length / 2)];
    const inliers: Array<[number, number, number]> = snaps
      .filter((s) => Math.abs(s[0] - medD) <= 1.5)
      .map((s) => [s[1], s[2], 0.5 + 0.5 * (s[3] / (s[3] + 60))]);
    refinedLines.push((inliers.length >= 10 && fitTlsLine(inliers, nx, ny)) || fallbackLine);
  }

  const c0 = intersectLines(refinedLines[3], refinedLines[0]);
  const c1 = intersectLines(refinedLines[0], refinedLines[1]);
  const c2 = intersectLines(refinedLines[1], refinedLines[2]);
  const c3 = intersectLines(refinedLines[2], refinedLines[3]);
  if (!c0 || !c1 || !c2 || !c3) return null;

  const out: Quad[] = [];
  pushQuadFromPx([c0, c1, c2, c3], sw, sh, out);
  return out[0] ?? null;
}

export function detectDocumentCorners(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): { corners: Quad; confidence: 'detected' | 'fallback' } {
  if (width < 16 || height < 16 || rgba.length < width * height * 4) {
    return { corners: createInsetQuad(0), confidence: 'fallback' };
  }

  const peak = Math.max(width, height);
  const sw = peak <= DETECTION_MAX_DIM ? width : Math.max(16, Math.round(width * (DETECTION_MAX_DIM / peak)));
  const sh = peak <= DETECTION_MAX_DIM ? height : Math.max(16, Math.round(height * (DETECTION_MAX_DIM / peak)));

  const baseRgb = downsampleAreaRgb(rgba, width, height, sw, sh);
  const sharpRgb: [Float32Array, Float32Array, Float32Array] = [
    blurSeparable3x3(baseRgb[0], sw, sh),
    blurSeparable3x3(baseRgb[1], sw, sh),
    blurSeparable3x3(baseRgb[2], sw, sh),
  ];

  const rMorph = Math.max(2, Math.min(3, Math.floor(Math.min(sw, sh) / 72)));
  const closedRgb = morphCloseRgb(sharpRgb, sw, sh, rMorph);
  const openedRgb = morphOpenRgb(sharpRgb, sw, sh, rMorph);

  const len = sw * sh;
  const closedLuma = new Float32Array(len);
  const openedLuma = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    closedLuma[i] = lumaRgb(closedRgb[0][i], closedRgb[1][i], closedRgb[2][i]);
    openedLuma[i] = lumaRgb(openedRgb[0][i], openedRgb[1][i], openedRgb[2][i]);
  }

  const logLut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    logLut[i] = 75 * Math.log(i + 18);
  }

  const sharpGrad = computeColorGradient(sharpRgb, sw, sh, logLut);
  const closedGrad = computeColorGradient(closedRgb, sw, sh, logLut);
  const openedGrad = computeColorGradient(openedRgb, sw, sh, logLut);

  const sharpEdges = extractHysteresisEdges(sharpGrad, sw, sh);
  const closedEdges = extractHysteresisEdges(closedGrad, sw, sh);
  const openedEdges = extractHysteresisEdges(openedGrad, sw, sh);

  const rawCandidates: Quad[] = [];
  generateHoughCandidates([closedEdges, openedEdges, sharpEdges], sw, sh, rawCandidates);
  generateContourCandidates(closedRgb, closedLuma, openedLuma, sw, sh, rawCandidates);

  const candidates: Quad[] = [];
  for (const cand of rawCandidates) {
    const dup = candidates.some((existing) =>
      [0, 1, 2, 3].every(
        (i) => Math.abs(existing[i].x - cand[i].x) < 0.005 && Math.abs(existing[i].y - cand[i].y) < 0.005,
      ),
    );
    if (!dup) candidates.push(cand);
  }

  const substrate = analyzeBorderSubstrate(sharpRgb, sw, sh);
  let bestQuad: Quad | null = null;
  let bestScore = 0;
  for (const cand of candidates) {
    const score = scoreQuad(cand, sharpGrad, sharpRgb, closedRgb, openedRgb, closedLuma, substrate, sw, sh, logLut);
    if (score > bestScore) {
      bestScore = score;
      bestQuad = cand;
    }
  }

  if (!bestQuad || bestScore < 0.22) {
    return {
      corners: createInsetQuad(0),
      confidence: isFullBleedDocument(substrate, sharpRgb, sw, sh) ? 'detected' : 'fallback',
    };
  }

  const refined = refineQuadEdges(bestQuad, sharpGrad, sw, sh);
  if (refined) {
    const refinedScore = scoreQuad(refined, sharpGrad, sharpRgb, closedRgb, openedRgb, closedLuma, substrate, sw, sh, logLut);
    if (refinedScore >= bestScore * 0.98) {
      return { corners: refined, confidence: 'detected' };
    }
  }

  return { corners: bestQuad, confidence: 'detected' };
}

export function computeOutputDimensions(
  srcW: number,
  srcH: number,
  quad: Quad,
  maxDim = 2000,
): { width: number; height: number } {
  const [tl, tr, br, bl] = quad;
  const topW = Math.hypot((tr.x - tl.x) * srcW, (tr.y - tl.y) * srcH);
  const botW = Math.hypot((br.x - bl.x) * srcW, (br.y - bl.y) * srcH);
  const leftH = Math.hypot((bl.x - tl.x) * srcW, (bl.y - tl.y) * srcH);
  const rightH = Math.hypot((br.x - tr.x) * srcW, (br.y - tr.y) * srcH);

  let w = Math.max(64, Math.round(Math.max(topW, botW)));
  let h = Math.max(64, Math.round(Math.max(leftH, rightH)));

  const peak = Math.max(w, h);
  if (peak > maxDim) {
    const ratio = maxDim / peak;
    w = Math.max(64, Math.round(w * ratio));
    h = Math.max(64, Math.round(h * ratio));
  }
  return { width: w, height: h };
}

export function solveHomography(from: Quad, to: Quad): Float64Array {
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const x = from[i].x;
    const y = from[i].y;
    const u = to[i].x;
    const v = to[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(A[col][col]);
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(A[r][col]);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      [A[col], A[pivotRow]] = [A[pivotRow], A[col]];
      [b[col], b[pivotRow]] = [b[pivotRow], b[col]];
    }
    const pivot = A[col][col];
    if (Math.abs(pivot) < 1e-12) {
      return new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    }
    for (let r = col + 1; r < n; r++) {
      const factor = A[r][col] / pivot;
      for (let c = col; c < n; c++) {
        A[r][c] -= factor * A[col][c];
      }
      b[r] -= factor * b[col];
    }
  }

  const h = new Float64Array(9);
  h[8] = 1;
  for (let r = n - 1; r >= 0; r--) {
    let sum = b[r];
    for (let c = r + 1; c < n; c++) {
      sum -= A[r][c] * h[c];
    }
    h[r] = sum / A[r][r];
  }
  return h;
}

export function warpPerspective(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  quad: Quad,
  outW: number,
  outH: number,
): Uint8ClampedArray {
  const dstQuad: Quad = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 },
  ];
  const srcPxQuad: Quad = [
    { x: quad[0].x * (srcW - 1), y: quad[0].y * (srcH - 1) },
    { x: quad[1].x * (srcW - 1), y: quad[1].y * (srcH - 1) },
    { x: quad[2].x * (srcW - 1), y: quad[2].y * (srcH - 1) },
    { x: quad[3].x * (srcW - 1), y: quad[3].y * (srcH - 1) },
  ];

  const H = solveHomography(dstQuad, srcPxQuad);
  const out = new Uint8ClampedArray(outW * outH * 4);

  for (let dy = 0; dy < outH; dy++) {
    for (let dx = 0; dx < outW; dx++) {
      const denom = H[6] * dx + H[7] * dy + 1;
      const sx = (H[0] * dx + H[1] * dy + H[2]) / denom;
      const sy = (H[3] * dx + H[4] * dy + H[5]) / denom;

      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const y1 = Math.min(srcH - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const fy = Math.max(0, Math.min(1, sy - y0));

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const outIdx = (dy * outW + dx) * 4;
      out[outIdx] = Math.round(srcRgba[i00] * w00 + srcRgba[i10] * w10 + srcRgba[i01] * w01 + srcRgba[i11] * w11);
      out[outIdx + 1] = Math.round(
        srcRgba[i00 + 1] * w00 + srcRgba[i10 + 1] * w10 + srcRgba[i01 + 1] * w01 + srcRgba[i11 + 1] * w11,
      );
      out[outIdx + 2] = Math.round(
        srcRgba[i00 + 2] * w00 + srcRgba[i10 + 2] * w10 + srcRgba[i01 + 2] * w01 + srcRgba[i11 + 2] * w11,
      );
      out[outIdx + 3] = 255;
    }
  }

  return out;
}

export function splitBookSpreadQuads(quad: Quad, rotation: Rotation = 0): [Quad, Quad] {
  const [tl, tr, br, bl] = quad;
  const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 });
  const topMid = mid(tl, tr);
  const rightMid = mid(tr, br);
  const botMid = mid(bl, br);
  const leftMid = mid(tl, bl);

  if (rotation === 90) {
    return [
      [leftMid, rightMid, br, bl],
      [tl, tr, rightMid, leftMid],
    ];
  }
  if (rotation === 180) {
    return [
      [topMid, tr, br, botMid],
      [tl, topMid, botMid, bl],
    ];
  }
  if (rotation === 270) {
    return [
      [tl, tr, rightMid, leftMid],
      [leftMid, rightMid, br, bl],
    ];
  }
  return [
    [tl, topMid, botMid, bl],
    [topMid, tr, br, botMid],
  ];
}
