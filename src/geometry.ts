import type { Point, Quad, Rotation } from './types';

export type EdgeIndex = 0 | 1 | 2 | 3;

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

function isConvexQuad(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const currentSign = cross > 0 ? 1 : -1;
    if (sign === 0) sign = currentSign;
    else if (sign !== currentSign) return false;
  }
  return true;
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

export function detectDocumentCorners(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): { corners: Quad; confidence: 'detected' | 'fallback' } {
  if (width < 16 || height < 16 || rgba.length < width * height * 4) {
    return { corners: createInsetQuad(0.06), confidence: 'fallback' };
  }

  const targetMax = 240;
  const scale = Math.min(1, targetMax / Math.max(width, height));
  const sw = Math.max(16, Math.round(width * scale));
  const sh = Math.max(16, Math.round(height * scale));
  const gray = new Float32Array(sw * sh);

  for (let y = 0; y < sh; y++) {
    const sy = Math.min(height - 1, Math.floor((y / sh) * height));
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(width - 1, Math.floor((x / sw) * width));
      const idx = (sy * width + sx) * 4;
      gray[y * sw + x] = 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
    }
  }

  const blurred = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let sum = 0;
      let cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= sh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= sw) continue;
          sum += gray[ny * sw + nx];
          cnt++;
        }
      }
      blurred[y * sw + x] = sum / cnt;
    }
  }

  const grad = new Float32Array(sw * sh);
  let sumG = 0;
  let sumG2 = 0;
  let interiorCount = 0;
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const tl = blurred[(y - 1) * sw + (x - 1)];
      const tc = blurred[(y - 1) * sw + x];
      const tr = blurred[(y - 1) * sw + (x + 1)];
      const ml = blurred[y * sw + (x - 1)];
      const mr = blurred[y * sw + (x + 1)];
      const bl = blurred[(y + 1) * sw + (x - 1)];
      const bc = blurred[(y + 1) * sw + x];
      const br = blurred[(y + 1) * sw + (x + 1)];
      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const mag = Math.hypot(gx, gy);
      grad[y * sw + x] = mag;
      sumG += mag;
      sumG2 += mag * mag;
      interiorCount++;
    }
  }

  if (interiorCount === 0) {
    return { corners: createInsetQuad(0.06), confidence: 'fallback' };
  }

  const mean = sumG / interiorCount;
  const variance = Math.max(0, sumG2 / interiorCount - mean * mean);
  const threshold = Math.max(32, mean + 1.45 * Math.sqrt(variance));

  const edgePoints: Point[] = [];
  for (let y = 2; y < sh - 2; y++) {
    for (let x = 2; x < sw - 2; x++) {
      if (grad[y * sw + x] < threshold) continue;
      let neighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (grad[(y + dy) * sw + (x + dx)] >= threshold * 0.8) neighbors++;
        }
      }
      if (neighbors >= 2) {
        edgePoints.push({ x: x / (sw - 1), y: y / (sh - 1) });
      }
    }
  }

  if (edgePoints.length < 30) {
    return { corners: createInsetQuad(0.06), confidence: 'fallback' };
  }

  // Project onto diagonals x+y and x-y to find extreme quadrilateral corners.
  let tl = edgePoints[0];
  let br = edgePoints[0];
  let tr = edgePoints[0];
  let bl = edgePoints[0];
  let minSum = Infinity;
  let maxSum = -Infinity;
  let maxDiff = -Infinity;
  let minDiff = Infinity;

  for (const p of edgePoints) {
    const s = p.x + p.y;
    const d = p.x - p.y;
    if (s < minSum) {
      minSum = s;
      tl = p;
    }
    if (s > maxSum) {
      maxSum = s;
      br = p;
    }
    if (d > maxDiff) {
      maxDiff = d;
      tr = p;
    }
    if (d < minDiff) {
      minDiff = d;
      bl = p;
    }
  }

  const candidate = orderCorners([tl, tr, br, bl]);
  const area = quadArea(candidate);
  const minEdge = Math.min(
    Math.hypot(candidate[1].x - candidate[0].x, candidate[1].y - candidate[0].y),
    Math.hypot(candidate[2].x - candidate[1].x, candidate[2].y - candidate[1].y),
    Math.hypot(candidate[3].x - candidate[2].x, candidate[3].y - candidate[2].y),
    Math.hypot(candidate[0].x - candidate[3].x, candidate[0].y - candidate[3].y),
  );

  if (!isConvexQuad(candidate) || area < 0.16 || area > 0.96 || minEdge < 0.16) {
    return { corners: createInsetQuad(0.06), confidence: 'fallback' };
  }

  return { corners: candidate, confidence: 'detected' };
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
