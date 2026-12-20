use core::f32::consts::{FRAC_1_SQRT_2, PI};

use crate::{DetectionConfidence, Point, Quad};

pub const DETECTION_MAX_DIM: u32 = 256;

pub fn clamp01(value: f32) -> f32 {
    if value.is_nan() || value < 0.0 {
        return 0.0;
    }
    if value > 1.0 {
        return 1.0;
    }
    value
}

pub fn create_inset_quad(margin: f32) -> Quad {
    let m = margin.clamp(0.0, 0.4);
    [
        Point::new(m, m),
        Point::new(1.0 - m, m),
        Point::new(1.0 - m, 1.0 - m),
        Point::new(m, 1.0 - m),
    ]
}

// Sort arbitrarily ordered corners clockwise as [TL, TR, BR, BL] via centroid angle.
pub fn order_corners(points: &[Point]) -> Result<Quad, &'static str> {
    if points.len() != 4 {
        return Err("order_corners requires exactly 4 points");
    }

    let mut clamped = [Point::new(0.0, 0.0); 4];
    let mut cx = 0.0_f32;
    let mut cy = 0.0_f32;
    for (i, p) in points.iter().enumerate() {
        let cp = Point::new(clamp01(p.x), clamp01(p.y));
        cx += cp.x;
        cy += cp.y;
        clamped[i] = cp;
    }
    cx *= 0.25;
    cy *= 0.25;

    let mut angles = [0.0_f32; 4];
    for (i, p) in clamped.iter().enumerate() {
        angles[i] = (p.y - cy).atan2(p.x - cx);
    }
    for i in 0..4 {
        for j in (i + 1)..4 {
            if angles[j] < angles[i] {
                angles.swap(i, j);
                clamped.swap(i, j);
            }
        }
    }

    let mut rx = 1e-6_f32;
    let mut ry = 1e-6_f32;
    for p in &clamped {
        rx = rx.max((p.x - cx).abs());
        ry = ry.max((p.y - cy).abs());
    }

    let mut tl_index = 0usize;
    let mut min_ang_dist = f32::INFINITY;
    let target = -0.75 * PI;
    for (i, p) in clamped.iter().enumerate() {
        let a = ((p.y - cy) / ry).atan2((p.x - cx) / rx);
        let mut d = (a - target).rem_euclid(2.0 * PI);
        if d > PI {
            d = 2.0 * PI - d;
        }
        if d < min_ang_dist {
            min_ang_dist = d;
            tl_index = i;
        }
    }

    Ok([
        clamped[tl_index],
        clamped[(tl_index + 1) % 4],
        clamped[(tl_index + 2) % 4],
        clamped[(tl_index + 3) % 4],
    ])
}

fn quad_area(q: &Quad) -> f32 {
    let mut area = 0.0_f32;
    for i in 0..4 {
        let a = q[i];
        let b = q[(i + 1) % 4];
        area += a.x * b.y - b.x * a.y;
    }
    area.abs() * 0.5
}

struct GradField {
    gx: Vec<f32>,
    gy: Vec<f32>,
    mag: Vec<f32>,
}

#[derive(Clone, Copy)]
struct EdgePixel {
    x: usize,
    y: usize,
    ux: f32,
    uy: f32,
    mag: f32,
}

#[derive(Clone, Copy)]
struct FittedLine {
    nx: f32,
    ny: f32,
    d: f32,
    mid_x: f32,
    mid_y: f32,
    strength: f32,
}

#[inline(always)]
fn dist2(dx: f32, dy: f32) -> f32 {
    (dx * dx + dy * dy).sqrt()
}

#[inline(always)]
fn rgb_dist(a: [f32; 3], b: [f32; 3]) -> f32 {
    let dr = a[0] - b[0];
    let dg = a[1] - b[1];
    let db = a[2] - b[2];
    (dr * dr + dg * dg + db * db).sqrt() * (1.0 / 1.732_050_8)
}

struct BorderSubstrate {
    border_rgb: [f32; 3],
    border_luma: f32,
    uniform_paper_perimeter: bool,
}

fn shell_sort_by<T, F: FnMut(&T, &T) -> bool>(slice: &mut [T], mut less: F) {
    let n = slice.len();
    let mut gap = n / 2;
    while gap > 0 {
        for i in gap..n {
            let mut j = i;
            while j >= gap && less(&slice[j], &slice[j - gap]) {
                slice.swap(j, j - gap);
                j -= gap;
            }
        }
        gap /= 2;
    }
}

#[inline]
fn luma_rgb(r: f32, g: f32, b: f32) -> f32 {
    0.2126 * r + 0.7152 * g + 0.0722 * b
}

#[inline]
fn sample_bilinear(buf: &[f32], w: usize, h: usize, x: f32, y: f32) -> f32 {
    let cx = x.clamp(0.0, (w - 1) as f32);
    let cy = y.clamp(0.0, (h - 1) as f32);
    let x0 = (cx.floor() as usize).min(w - 1);
    let y0 = (cy.floor() as usize).min(h - 1);
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = cx - x0 as f32;
    let fy = cy - y0 as f32;
    let v00 = buf[y0 * w + x0];
    let v10 = buf[y0 * w + x1];
    let v01 = buf[y1 * w + x0];
    let v11 = buf[y1 * w + x1];
    let top = v00 + (v10 - v00) * fx;
    let bot = v01 + (v11 - v01) * fx;
    top + (bot - top) * fy
}

fn downsample_area_rgb(
    rgba: &[u8],
    src_w: usize,
    src_h: usize,
    sw: usize,
    sh: usize,
) -> [Vec<f32>; 3] {
    let len = sw * sh;
    let mut r = vec![0.0_f32; len];
    let mut g = vec![0.0_f32; len];
    let mut b = vec![0.0_f32; len];

    if sw == src_w && sh == src_h {
        for i in 0..len {
            let p = i * 4;
            r[i] = rgba[p] as f32;
            g[i] = rgba[p + 1] as f32;
            b[i] = rgba[p + 2] as f32;
        }
        return [r, g, b];
    }

    for y in 0..sh {
        let sy0 = (y * src_h) / sh;
        let sy1 = (((y + 1) * src_h) / sh).max(sy0 + 1).min(src_h);
        for x in 0..sw {
            let sx0 = (x * src_w) / sw;
            let sx1 = (((x + 1) * src_w) / sw).max(sx0 + 1).min(src_w);
            let mut sr = 0.0_f32;
            let mut sg = 0.0_f32;
            let mut sb = 0.0_f32;
            let mut cnt = 0.0_f32;
            for sy in sy0..sy1 {
                let row = sy * src_w;
                for sx in sx0..sx1 {
                    let p = (row + sx) * 4;
                    sr += rgba[p] as f32;
                    sg += rgba[p + 1] as f32;
                    sb += rgba[p + 2] as f32;
                    cnt += 1.0;
                }
            }
            let inv = 1.0 / cnt;
            let idx = y * sw + x;
            r[idx] = sr * inv;
            g[idx] = sg * inv;
            b[idx] = sb * inv;
        }
    }
    [r, g, b]
}

fn blur_separable_3x3(src: &[f32], w: usize, h: usize) -> Vec<f32> {
    let mut tmp = vec![0.0_f32; w * h];
    let mut out = vec![0.0_f32; w * h];
    let wm1 = w - 1;
    let hm1 = h - 1;

    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(wm1);
            tmp[row + x] = (src[row + xm] + 2.0 * src[row + x] + src[row + xp]) * 0.25;
        }
    }
    for y in 0..h {
        let ym = y.saturating_sub(1) * w;
        let y0 = y * w;
        let yp = (y + 1).min(hm1) * w;
        for x in 0..w {
            out[y0 + x] = (tmp[ym + x] + 2.0 * tmp[y0 + x] + tmp[yp + x]) * 0.25;
        }
    }
    out
}

fn morph_1d_pass(src: &[f32], w: usize, h: usize, radius: usize, is_dilate: bool) -> Vec<f32> {
    let mut tmp = vec![0.0_f32; w * h];
    let mut out = vec![0.0_f32; w * h];
    let wm1 = w - 1;
    let hm1 = h - 1;

    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let x0 = x.saturating_sub(radius);
            let x1 = (x + radius).min(wm1);
            let mut acc = src[row + x0];
            if is_dilate {
                for nx in (x0 + 1)..=x1 {
                    acc = acc.max(src[row + nx]);
                }
            } else {
                for nx in (x0 + 1)..=x1 {
                    acc = acc.min(src[row + nx]);
                }
            }
            tmp[row + x] = acc;
        }
    }

    for y in 0..h {
        let y0 = y.saturating_sub(radius);
        let y1 = (y + radius).min(hm1);
        for x in 0..w {
            let mut acc = tmp[y0 * w + x];
            if is_dilate {
                for ny in (y0 + 1)..=y1 {
                    acc = acc.max(tmp[ny * w + x]);
                }
            } else {
                for ny in (y0 + 1)..=y1 {
                    acc = acc.min(tmp[ny * w + x]);
                }
            }
            out[y * w + x] = acc;
        }
    }
    out
}

fn morph_close_rgb(rgb: &[Vec<f32>; 3], w: usize, h: usize, r: usize) -> [Vec<f32>; 3] {
    [
        morph_1d_pass(&morph_1d_pass(&rgb[0], w, h, r, true), w, h, r, false),
        morph_1d_pass(&morph_1d_pass(&rgb[1], w, h, r, true), w, h, r, false),
        morph_1d_pass(&morph_1d_pass(&rgb[2], w, h, r, true), w, h, r, false),
    ]
}

fn morph_open_rgb(rgb: &[Vec<f32>; 3], w: usize, h: usize, r: usize) -> [Vec<f32>; 3] {
    [
        morph_1d_pass(&morph_1d_pass(&rgb[0], w, h, r, false), w, h, r, true),
        morph_1d_pass(&morph_1d_pass(&rgb[1], w, h, r, false), w, h, r, true),
        morph_1d_pass(&morph_1d_pass(&rgb[2], w, h, r, false), w, h, r, true),
    ]
}

fn compute_color_gradient(rgb: &[Vec<f32>; 3], sw: usize, sh: usize, log_lut: &[f32; 256]) -> GradField {
    let len = sw * sh;
    let mut f0 = vec![0.0_f32; len];
    let mut f1 = vec![0.0_f32; len];
    let mut f2 = vec![0.0_f32; len];
    let mut f3 = vec![0.0_f32; len];

    for i in 0..len {
        let r = rgb[0][i];
        let g = rgb[1][i];
        let b = rgb[2][i];
        let luma = luma_rgb(r, g, b);
        f0[i] = luma;
        f1[i] = log_lut[(luma.clamp(0.0, 255.0)) as usize];
        f2[i] = 0.9 * (r - g);
        f3[i] = 0.9 * (0.5 * (r + g) - b);
    }

    let mut gx = vec![0.0_f32; len];
    let mut gy = vec![0.0_f32; len];
    let mut mag = vec![0.0_f32; len];
    let fields = [&f0, &f1, &f2, &f3];

    for y in 1..(sh - 1) {
        let rm = (y - 1) * sw;
        let r0 = y * sw;
        let rp = (y + 1) * sw;
        for x in 1..(sw - 1) {
            let mut best_sq = -1.0_f32;
            let mut best_gx = 0.0_f32;
            let mut best_gy = 0.0_f32;
            for f in fields {
                let tl = f[rm + x - 1];
                let tc = f[rm + x];
                let tr = f[rm + x + 1];
                let ml = f[r0 + x - 1];
                let mr = f[r0 + x + 1];
                let bl = f[rp + x - 1];
                let bc = f[rp + x];
                let br = f[rp + x + 1];
                let fgx = -tl + tr - 2.0 * ml + 2.0 * mr - bl + br;
                let fgy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;
                let sq = fgx * fgx + fgy * fgy;
                if sq > best_sq {
                    best_sq = sq;
                    best_gx = fgx;
                    best_gy = fgy;
                }
            }
            let idx = r0 + x;
            gx[idx] = best_gx;
            gy[idx] = best_gy;
            mag[idx] = best_sq.max(0.0).sqrt();
        }
    }

    GradField { gx, gy, mag }
}

fn extract_hysteresis_edges(grad: &GradField, sw: usize, sh: usize) -> Vec<EdgePixel> {
    let len = sw * sh;
    let mut nms = vec![0.0_f32; len];
    let mut max_nms = 0.0_f32;
    let mut interior_count = 0usize;

    for y in 1..(sh - 1) {
        for x in 1..(sw - 1) {
            let idx = y * sw + x;
            let m = grad.mag[idx];
            if m <= 1e-4 {
                interior_count += 1;
                continue;
            }
            let gxv = grad.gx[idx];
            let gyv = grad.gy[idx];
            let ax = gxv.abs();
            let ay = gyv.abs();
            let (m1, m2) = if ay <= 0.414_213_57 * ax {
                (grad.mag[idx - 1], grad.mag[idx + 1])
            } else if ay >= 2.414_213_5 * ax {
                (grad.mag[(y - 1) * sw + x], grad.mag[(y + 1) * sw + x])
            } else if gxv * gyv >= 0.0 {
                (grad.mag[(y - 1) * sw + (x - 1)], grad.mag[(y + 1) * sw + (x + 1)])
            } else {
                (grad.mag[(y - 1) * sw + (x + 1)], grad.mag[(y + 1) * sw + (x - 1)])
            };
            if m >= m1 && m >= m2 {
                nms[idx] = m;
                if m > max_nms {
                    max_nms = m;
                }
            }
            interior_count += 1;
        }
    }

    if interior_count == 0 || max_nms < 16.0 {
        return Vec::new();
    }

    const BINS: usize = 512;
    let mut hist = [0u32; BINS];
    let scale = (BINS - 1) as f32 / max_nms;
    for y in 1..(sh - 1) {
        let row = y * sw;
        for x in 1..(sw - 1) {
            let v = nms[row + x];
            let bin = ((v * scale) as usize).min(BINS - 1);
            hist[bin] += 1;
        }
    }

    let target = (interior_count as f64 * 0.995).ceil() as u32;
    let mut cum = 0u32;
    let mut p995_bin = BINS - 1;
    for (b, &cnt) in hist.iter().enumerate() {
        cum += cnt;
        if cum >= target {
            p995_bin = b;
            break;
        }
    }
    let p995 = (p995_bin as f32 + 0.5) * (max_nms / (BINS - 1) as f32);
    if p995 < 16.0 {
        return Vec::new();
    }

    let high = (0.22 * p995).clamp(22.0, 92.0);
    let low = (0.45 * high).max(12.0);

    let mut visited = vec![false; len];
    let mut stack = Vec::with_capacity(512);
    for y in 1..(sh - 1) {
        let row = y * sw;
        for x in 1..(sw - 1) {
            let idx = row + x;
            if nms[idx] >= high {
                visited[idx] = true;
                stack.push((x, y));
            }
        }
    }

    while let Some((x, y)) = stack.pop() {
        for dy in -1isize..=1 {
            let ny = (y as isize + dy) as usize;
            if ny == 0 || ny >= sh - 1 {
                continue;
            }
            for dx in -1isize..=1 {
                if dx == 0 && dy == 0 {
                    continue;
                }
                let nx = (x as isize + dx) as usize;
                if nx == 0 || nx >= sw - 1 {
                    continue;
                }
                let nidx = ny * sw + nx;
                if !visited[nidx] && nms[nidx] >= low {
                    visited[nidx] = true;
                    stack.push((nx, ny));
                }
            }
        }
    }

    let mut edges = Vec::with_capacity(1024);
    for y in 1..(sh - 1) {
        let row = y * sw;
        for x in 1..(sw - 1) {
            let idx = row + x;
            if visited[idx] {
                let m = grad.mag[idx];
                if m > 1e-4 {
                    let inv = 1.0 / m;
                    edges.push(EdgePixel {
                        x,
                        y,
                        ux: grad.gx[idx] * inv,
                        uy: grad.gy[idx] * inv,
                        mag: m,
                    });
                }
            }
        }
    }
    edges
}

fn canonicalize_line(mut nx: f32, mut ny: f32, mut d: f32) -> (f32, f32, f32) {
    let norm = dist2(nx, ny);
    if norm > 1e-8 {
        nx /= norm;
        ny /= norm;
        d /= norm;
    }
    if nx < -1e-6 || (nx.abs() <= 1e-6 && ny < 0.0) {
        nx = -nx;
        ny = -ny;
        d = -d;
    }
    (nx, ny, d)
}

fn fit_tls_line(pts: &[(f32, f32, f32)], fallback_nx: f32, fallback_ny: f32) -> Option<FittedLine> {
    if pts.len() < 2 {
        return None;
    }
    let mut sum_w = 0.0_f64;
    let mut sum_x = 0.0_f64;
    let mut sum_y = 0.0_f64;
    for &(x, y, w) in pts {
        let wf = w as f64;
        sum_w += wf;
        sum_x += wf * x as f64;
        sum_y += wf * y as f64;
    }
    if sum_w <= 1e-6 {
        return None;
    }
    let mx = sum_x / sum_w;
    let my = sum_y / sum_w;

    let mut sxx = 0.0_f64;
    let mut syy = 0.0_f64;
    let mut sxy = 0.0_f64;
    for &(x, y, w) in pts {
        let wf = w as f64;
        let dx = x as f64 - mx;
        let dy = y as f64 - my;
        sxx += wf * dx * dx;
        syy += wf * dy * dy;
        sxy += wf * dx * dy;
    }

    let (nx0, ny0) = if (sxx - syy).abs() < 1e-9 && sxy.abs() < 1e-9 {
        (fallback_nx, fallback_ny)
    } else {
        let theta = 0.5 * (2.0 * sxy).atan2(sxx - syy);
        (-theta.sin() as f32, theta.cos() as f32)
    };
    let d0 = nx0 * mx as f32 + ny0 * my as f32;
    let (nx, ny, d) = canonicalize_line(nx0, ny0, d0);
    Some(FittedLine {
        nx,
        ny,
        d,
        mid_x: mx as f32,
        mid_y: my as f32,
        strength: sum_w as f32,
    })
}

fn extract_hough_lines(edges: &[EdgePixel], sw: usize, sh: usize) -> Vec<FittedLine> {
    if edges.len() < 16 {
        return Vec::new();
    }

    const N_THETA: usize = 180;
    let mut cos_t = [0.0_f32; N_THETA];
    let mut sin_t = [0.0_f32; N_THETA];
    for t in 0..N_THETA {
        let rad = (t as f32) * (PI / 180.0);
        cos_t[t] = rad.cos();
        sin_t[t] = rad.sin();
    }

    let cx = (sw - 1) as f32 * 0.5;
    let cy = (sh - 1) as f32 * 0.5;
    let rho_max = (dist2(sw as f32, sh as f32) * 0.5).ceil() as isize + 2;
    let n_rho = (2 * rho_max + 1) as usize;
    let mut acc = vec![0.0_f32; N_THETA * n_rho];

    for ep in edges {
        let mut ang = ep.uy.atan2(ep.ux);
        if ang < 0.0 {
            ang += PI;
        }
        let t0 = ((ang * (180.0 / PI)).round() as isize).rem_euclid(N_THETA as isize);
        let w = 0.5 + 0.5 * (ep.mag / (ep.mag + 60.0));
        let dx = ep.x as f32 - cx;
        let dy = ep.y as f32 - cy;
        for dt in -8isize..=8 {
            let tw = 1.0 - (dt.abs() as f32) / 10.0;
            let t = (t0 + dt).rem_euclid(N_THETA as isize) as usize;
            let rho = dx * cos_t[t] + dy * sin_t[t];
            let r_idx = (rho.round() as isize + rho_max).clamp(0, (n_rho - 1) as isize) as usize;
            acc[t * n_rho + r_idx] += w * tw;
        }
    }

    let min_dim = sw.min(sh) as f32;
    let max_dim = sw.max(sh) as f32;
    let min_votes = (min_dim * 0.11).max(14.0);
    let mut raw_peaks: Vec<(f32, usize, isize)> = Vec::new();

    for t in 0..N_THETA {
        let row = t * n_rho;
        for r in 0..n_rho {
            let v = acc[row + r];
            if v < min_votes {
                continue;
            }
            let mut is_max = true;
            'nbr: for dt in -1isize..=1 {
                let tt_raw = t as isize + dt;
                let wrapped = !(0..N_THETA as isize).contains(&tt_raw);
                let tt = tt_raw.rem_euclid(N_THETA as isize) as usize;
                let r_center = if wrapped { (n_rho - 1) as isize - r as isize } else { r as isize };
                for dr in -1isize..=1 {
                    if dt == 0 && dr == 0 {
                        continue;
                    }
                    let rr = r_center + dr;
                    if rr >= 0 && rr < n_rho as isize && acc[tt * n_rho + rr as usize] > v {
                        is_max = false;
                        break 'nbr;
                    }
                }
            }
            if is_max {
                raw_peaks.push((v, t, r as isize - rho_max));
            }
        }
    }

    shell_sort_by(&mut raw_peaks, |a, b| a.0 > b.0);
    let suppress_rho = (sw.min(sh) / 24).clamp(6, 12) as f32;
    let mut peaks: Vec<(f32, usize, isize)> = Vec::with_capacity(12);
    for (v, t, rho) in raw_peaks {
        let rho_f = rho as f32;
        let suppressed = peaks.iter().any(|&(_, pt, prho)| {
            let dt_raw = t.abs_diff(pt);
            let (dt, prho_cmp) = if dt_raw > 90 {
                (180 - dt_raw, -(prho as f32))
            } else {
                (dt_raw, prho as f32)
            };
            dt <= 6 && (rho_f - prho_cmp).abs() <= suppress_rho
        });
        if !suppressed {
            peaks.push((v, t, rho));
            if peaks.len() >= 12 {
                break;
            }
        }
    }

    let max_gap = 14.0_f32.max(0.08 * max_dim);
    let min_span = 0.12 * min_dim;
    let mut lines = Vec::with_capacity(peaks.len());

    for &(_votes, t, rho) in &peaks {
        let nx0 = cos_t[t];
        let ny0 = sin_t[t];
        let d0 = nx0 * cx + ny0 * cy + rho as f32;
        let tx0 = -ny0;
        let ty0 = nx0;

        let mut inliers: Vec<(f32, f32, f32, f32)> = Vec::new();
        for ep in edges {
            let x = ep.x as f32;
            let y = ep.y as f32;
            if (nx0 * x + ny0 * y - d0).abs() <= 2.8 && (ep.ux * nx0 + ep.uy * ny0).abs() >= 0.90 {
                let s = x * tx0 + y * ty0;
                let w = 0.5 + 0.5 * (ep.mag / (ep.mag + 60.0));
                inliers.push((s, x, y, w));
            }
        }
        if inliers.len() < 10 {
            continue;
        }
        shell_sort_by(&mut inliers, |a, b| a.0 < b.0);

        let mut best_start = 0usize;
        let mut best_end = 0usize;
        let mut best_w = 0.0_f32;
        let mut cur_start = 0usize;
        let mut cur_w = inliers[0].3;

        for i in 1..inliers.len() {
            if inliers[i].0 - inliers[i - 1].0 > max_gap {
                if cur_w > best_w {
                    best_w = cur_w;
                    best_start = cur_start;
                    best_end = i;
                }
                cur_start = i;
                cur_w = inliers[i].3;
            } else {
                cur_w += inliers[i].3;
            }
        }
        if cur_w > best_w {
            best_start = cur_start;
            best_end = inliers.len();
        }

        let cluster = &inliers[best_start..best_end];
        let span = if cluster.len() >= 2 {
            cluster[cluster.len() - 1].0 - cluster[0].0
        } else {
            0.0
        };
        if cluster.len() < 10 || span < min_span {
            continue;
        }

        let pts: Vec<(f32, f32, f32)> = cluster.iter().map(|&(_, x, y, w)| (x, y, w)).collect();
        if let Some(line) = fit_tls_line(&pts, nx0, ny0) {
            lines.push(line);
        }
    }

    lines
}

fn intersect_lines(a: FittedLine, b: FittedLine) -> Option<(f32, f32)> {
    let det = a.nx * b.ny - a.ny * b.nx;
    if det.abs() < 1e-5 {
        return None;
    }
    let x = (a.d * b.ny - a.ny * b.d) / det;
    let y = (a.nx * b.d - a.d * b.nx) / det;
    if !x.is_finite() || !y.is_finite() {
        return None;
    }
    Some((x, y))
}

fn line_acute_angle_deg(a: FittedLine, b: FittedLine) -> f32 {
    let dot = (a.nx * b.nx + a.ny * b.ny).abs().clamp(0.0, 1.0);
    dot.acos() * (180.0 / PI)
}

fn is_valid_document_quad_px(q: &Quad, sw: usize, sh: usize) -> bool {
    let area = quad_area(q);
    if !(0.08..=0.985).contains(&area) {
        return false;
    }

    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let px = [
        (q[0].x * fw, q[0].y * fh),
        (q[1].x * fw, q[1].y * fh),
        (q[2].x * fw, q[2].y * fh),
        (q[3].x * fw, q[3].y * fh),
    ];

    for i in 0..4 {
        let a = px[i];
        let b = px[(i + 1) % 4];
        let c = px[(i + 2) % 4];
        let cross = (b.0 - a.0) * (c.1 - b.1) - (b.1 - a.1) * (c.0 - b.0);
        if cross <= 1e-3 {
            return false;
        }
    }

    let mut edges = [0.0_f32; 4];
    for i in 0..4 {
        let a = px[i];
        let b = px[(i + 1) % 4];
        edges[i] = dist2(b.0 - a.0, b.1 - a.1);
    }

    let min_edge = edges.into_iter().fold(f32::INFINITY, f32::min);
    if min_edge < 0.09 * (sw.min(sh) as f32) {
        return false;
    }

    if edges[0].max(edges[2]) / edges[0].min(edges[2]) > 3.2 {
        return false;
    }
    if edges[1].max(edges[3]) / edges[1].min(edges[3]) > 3.2 {
        return false;
    }

    let avg_w = 0.5 * (edges[0] + edges[2]);
    let avg_h = 0.5 * (edges[1] + edges[3]);
    if avg_w.max(avg_h) / avg_w.min(avg_h) > 4.5 {
        return false;
    }

    for i in 0..4 {
        let prev = px[(i + 3) % 4];
        let cur = px[i];
        let next = px[(i + 1) % 4];
        let v1 = (prev.0 - cur.0, prev.1 - cur.1);
        let v2 = (next.0 - cur.0, next.1 - cur.1);
        let len = (dist2(v1.0, v1.1) * dist2(v2.0, v2.1)).max(1e-6);
        let cos_ang = ((v1.0 * v2.0 + v1.1 * v2.1) / len).clamp(-1.0, 1.0);
        let ang_deg = cos_ang.acos() * (180.0 / PI);
        if !(30.0..=150.0).contains(&ang_deg) {
            return false;
        }
    }

    true
}

fn push_quad_from_px(
    pts: [(f32, f32); 4],
    sw: usize,
    sh: usize,
    out: &mut Vec<Quad>,
) {
    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let margin_x = 0.03 * sw as f32;
    let margin_y = 0.03 * sh as f32;
    for &(x, y) in &pts {
        if x < -margin_x || x > fw + margin_x || y < -margin_y || y > fh + margin_y {
            return;
        }
    }
    let norm = [
        Point::new((pts[0].0.clamp(0.0, fw)) / fw, (pts[0].1.clamp(0.0, fh)) / fh),
        Point::new((pts[1].0.clamp(0.0, fw)) / fw, (pts[1].1.clamp(0.0, fh)) / fh),
        Point::new((pts[2].0.clamp(0.0, fw)) / fw, (pts[2].1.clamp(0.0, fh)) / fh),
        Point::new((pts[3].0.clamp(0.0, fw)) / fw, (pts[3].1.clamp(0.0, fh)) / fh),
    ];
    if let Ok(ordered) = order_corners(&norm) {
        if is_valid_document_quad_px(&ordered, sw, sh) {
            out.push(ordered);
        }
    }
}

fn generate_hough_candidates(
    edge_sets: [&[EdgePixel]; 3],
    sw: usize,
    sh: usize,
    candidates: &mut Vec<Quad>,
) {
    let mut pooled = Vec::new();
    for edges in edge_sets {
        pooled.extend(extract_hough_lines(edges, sw, sh));
    }
    if pooled.len() < 2 {
        return;
    }

    shell_sort_by(&mut pooled, |a, b| a.strength > b.strength);
    let mut lines: Vec<FittedLine> = Vec::with_capacity(24);
    for cand in pooled {
        let dup = lines.iter().any(|&k| {
            let ang = line_acute_angle_deg(k, cand);
            if ang >= 3.5 {
                return false;
            }
            let d1 = (k.nx * cand.mid_x + k.ny * cand.mid_y - k.d).abs();
            let d2 = (cand.nx * k.mid_x + cand.ny * k.mid_y - cand.d).abs();
            0.5 * (d1 + d2) < 4.5
        });
        if !dup {
            lines.push(cand);
            if lines.len() >= 20 {
                break;
            }
        }
    }

    let real_count = lines.len();
    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let frame_specs = [
        (1.0_f32, 0.0_f32, 0.0_f32, 0.0_f32, fh * 0.5, fh * 0.5),
        (1.0, 0.0, fw, fw, fh * 0.5, fh * 0.5),
        (0.0, 1.0, 0.0, fw * 0.5, 0.0, fw * 0.5),
        (0.0, 1.0, fh, fw * 0.5, fh, fw * 0.5),
    ];
    for &(nx, ny, d, mid_x, mid_y, strength) in &frame_specs {
        let (cnx, cny, cd) = canonicalize_line(nx, ny, d);
        lines.push(FittedLine {
            nx: cnx,
            ny: cny,
            d: cd,
            mid_x,
            mid_y,
            strength,
        });
    }

    let min_sep = 0.10 * (sw.min(sh) as f32);
    let pair_avg_normal = |idx_a: usize, idx_b: usize| -> (f32, f32) {
        let la = lines[idx_a];
        let mut lb = lines[idx_b];
        if la.nx * lb.nx + la.ny * lb.ny < 0.0 {
            lb.nx = -lb.nx;
            lb.ny = -lb.ny;
        }
        let ax = la.nx + lb.nx;
        let ay = la.ny + lb.ny;
        let alen = dist2(ax, ay).max(1e-6);
        (ax / alen, ay / alen)
    };

    let mut real_pairs: Vec<(f32, usize, usize)> = Vec::new();
    for i in 0..real_count {
        for j in (i + 1)..real_count {
            if line_acute_angle_deg(lines[i], lines[j]) > 54.0 {
                continue;
            }
            let (anx, any) = pair_avg_normal(i, j);
            let sep = ((lines[j].mid_x - lines[i].mid_x) * anx
                + (lines[j].mid_y - lines[i].mid_y) * any)
                .abs();
            if sep >= min_sep {
                // Dense text can fill the shortlist with closely spaced parallel lines.
                let strength = sep * (lines[i].strength * lines[j].strength).sqrt();
                real_pairs.push((strength, i, j));
            }
        }
    }
    shell_sort_by(&mut real_pairs, |a, b| a.0 > b.0);
    real_pairs.truncate(32);

    // Pair top real lines with near-parallel image boundaries for 1- or 2-edge clipped docs.
    let mut frame_pairs: Vec<(f32, usize, usize)> = Vec::new();
    for i in 0..real_count.min(12) {
        for j in real_count..lines.len() {
            if line_acute_angle_deg(lines[i], lines[j]) > 30.0 {
                continue;
            }
            let (anx, any) = pair_avg_normal(i, j);
            let sep = ((lines[j].mid_x - lines[i].mid_x) * anx
                + (lines[j].mid_y - lines[i].mid_y) * any)
                .abs();
            if sep >= min_sep {
                frame_pairs.push((lines[i].strength, i, j));
            }
        }
    }
    shell_sort_by(&mut frame_pairs, |a, b| a.0 > b.0);
    frame_pairs.truncate(12);

    let emit_pair_quad = |a1: usize, b1: usize, a2: usize, b2: usize, out: &mut Vec<Quad>| {
        if a1 == a2 || a1 == b2 || b1 == a2 || b1 == b2 {
            return;
        }
        let n1 = pair_avg_normal(a1, b1);
        let n2 = pair_avg_normal(a2, b2);
        if (n1.0 * n2.0 + n1.1 * n2.1).abs() > 0.84 {
            return;
        }
        let Some(c0) = intersect_lines(lines[a1], lines[a2]) else { return };
        let Some(c1) = intersect_lines(lines[a1], lines[b2]) else { return };
        let Some(c2) = intersect_lines(lines[b1], lines[b2]) else { return };
        let Some(c3) = intersect_lines(lines[b1], lines[a2]) else { return };
        push_quad_from_px([c0, c1, c2, c3], sw, sh, out);
    };

    for (p1, &(_, a1, b1)) in real_pairs.iter().enumerate() {
        for &(_, a2, b2) in real_pairs.iter().skip(p1 + 1) {
            emit_pair_quad(a1, b1, a2, b2, candidates);
        }
        for &(_, a2, b2) in &frame_pairs {
            emit_pair_quad(a1, b1, a2, b2, candidates);
        }
    }
    for (p1, &(_, a1, b1)) in frame_pairs.iter().enumerate() {
        for &(_, a2, b2) in frame_pairs.iter().skip(p1 + 1) {
            emit_pair_quad(a1, b1, a2, b2, candidates);
        }
    }
}

fn histogram_median(values: &[f32]) -> f32 {
    if values.is_empty() {
        return 0.0;
    }
    let mut hist = [0u32; 256];
    for &v in values {
        let bin = (v.round() as isize).clamp(0, 255) as usize;
        hist[bin] += 1;
    }
    let mid = values.len().div_ceil(2);
    let mut cum = 0usize;
    for (b, &c) in hist.iter().enumerate() {
        cum += c as usize;
        if cum >= mid {
            return b as f32;
        }
    }
    0.0
}

fn otsu_threshold(values: &[f32]) -> (f32, f32, f32) {
    if values.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    let mut hist = [0u32; 256];
    for &v in values {
        let bin = (v.round() as isize).clamp(0, 255) as usize;
        hist[bin] += 1;
    }
    let total = values.len() as f64;
    let mut sum_all = 0.0_f64;
    for (b, &c) in hist.iter().enumerate() {
        sum_all += (b as f64) * (c as f64);
    }

    let mut w_bg = 0.0_f64;
    let mut sum_bg = 0.0_f64;
    let mut best_var = -1.0_f64;
    let mut best_t = 0usize;
    let mut best_mean_lo = 0.0_f32;
    let mut best_mean_hi = 0.0_f32;

    for (t, &c) in hist.iter().enumerate().take(255) {
        w_bg += c as f64;
        if w_bg <= 0.0 {
            continue;
        }
        let w_fg = total - w_bg;
        if w_fg <= 0.0 {
            break;
        }
        sum_bg += (t as f64) * (c as f64);
        let m_bg = sum_bg / w_bg;
        let m_fg = (sum_all - sum_bg) / w_fg;
        let diff = m_bg - m_fg;
        let between = w_bg * w_fg * diff * diff;
        if between > best_var {
            best_var = between;
            best_t = t;
            best_mean_lo = m_bg as f32;
            best_mean_hi = m_fg as f32;
        }
    }
    (best_t as f32 + 0.5, best_mean_lo, best_mean_hi)
}

fn convex_hull_px(points: &[(f32, f32)]) -> Vec<(f32, f32)> {
    if points.len() < 3 {
        return points.to_vec();
    }
    let mut pts = points.to_vec();
    shell_sort_by(&mut pts, |a, b| a.0 < b.0 || (a.0 == b.0 && a.1 < b.1));
    pts.dedup_by(|a, b| (a.0 - b.0).abs() < 1e-4 && (a.1 - b.1).abs() < 1e-4);
    if pts.len() < 3 {
        return pts;
    }

    let cross = |o: (f32, f32), a: (f32, f32), b: (f32, f32)| -> f32 {
        (a.0 - o.0) * (b.1 - o.1) - (a.1 - o.1) * (b.0 - o.0)
    };

    let mut lower: Vec<(f32, f32)> = Vec::new();
    for &p in &pts {
        while lower.len() >= 2 && cross(lower[lower.len() - 2], lower[lower.len() - 1], p) <= 0.0 {
            lower.pop();
        }
        lower.push(p);
    }

    let mut upper: Vec<(f32, f32)> = Vec::new();
    for &p in pts.iter().rev() {
        while upper.len() >= 2 && cross(upper[upper.len() - 2], upper[upper.len() - 1], p) <= 0.0 {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    lower.extend(upper);
    lower
}

fn simplify_hull_to_quad(hull: &[(f32, f32)]) -> Option<[(f32, f32); 4]> {
    if hull.len() < 4 {
        return None;
    }
    let mut pts = hull.to_vec();
    while pts.len() > 4 {
        let n = pts.len();
        let mut min_idx = 0usize;
        let mut min_area = f32::INFINITY;
        for i in 0..n {
            let prev = pts[(i + n - 1) % n];
            let cur = pts[i];
            let next = pts[(i + 1) % n];
            let area = ((cur.0 - prev.0) * (next.1 - prev.1) - (cur.1 - prev.1) * (next.0 - prev.0)).abs();
            if area < min_area {
                min_area = area;
                min_idx = i;
            }
        }
        pts.remove(min_idx);
    }
    Some([pts[0], pts[1], pts[2], pts[3]])
}

fn derive_hull_chain_quads(
    hull: &[(f32, f32)],
    sw: usize,
    sh: usize,
    candidates: &mut Vec<Quad>,
) {
    let m = hull.len();
    if m < 4 {
        return;
    }

    let mut dirs = Vec::with_capacity(m);
    let mut lens = Vec::with_capacity(m);
    for i in 0..m {
        let a = hull[i];
        let b = hull[(i + 1) % m];
        let dx = b.0 - a.0;
        let dy = b.1 - a.1;
        let len = dist2(dx, dy).max(1e-6);
        dirs.push((dx / len, dy / len));
        lens.push(len);
    }

    let cos14 = (14.0_f32 * PI / 180.0).cos();
    let cos22 = (22.0_f32 * PI / 180.0).cos();

    let mut split_start = 0usize;
    for i in 0..m {
        let prev = (i + m - 1) % m;
        if dirs[prev].0 * dirs[i].0 + dirs[prev].1 * dirs[i].1 < cos14 {
            split_start = i;
            break;
        }
    }

    let mut chains: Vec<(f32, FittedLine)> = Vec::new();
    let mut idx = 0usize;
    while idx < m {
        let start_e = (split_start + idx) % m;
        let start_dir = dirs[start_e];
        let mut total_len = lens[start_e];
        let mut pts = vec![
            (hull[start_e].0, hull[start_e].1, lens[start_e]),
            (hull[(start_e + 1) % m].0, hull[(start_e + 1) % m].1, lens[start_e]),
        ];
        let mut prev_e = start_e;
        idx += 1;
        while idx < m {
            let cur_e = (split_start + idx) % m;
            let step_dot = dirs[prev_e].0 * dirs[cur_e].0 + dirs[prev_e].1 * dirs[cur_e].1;
            let span_dot = start_dir.0 * dirs[cur_e].0 + start_dir.1 * dirs[cur_e].1;
            if step_dot < cos14 || span_dot < cos22 {
                break;
            }
            let ep_end = hull[(cur_e + 1) % m];
            pts.push((ep_end.0, ep_end.1, lens[cur_e]));
            total_len += lens[cur_e];
            prev_e = cur_e;
            idx += 1;
        }
        if let Some(line) = fit_tls_line(&pts, -start_dir.1, start_dir.0) {
            chains.push((total_len, line));
        }
    }

    if chains.len() < 4 {
        return;
    }

    let mut ranked: Vec<(usize, f32)> = chains.iter().enumerate().map(|(i, c)| (i, c.0)).collect();
    shell_sort_by(&mut ranked, |a, b| a.1 > b.1);

    let mut top4: Vec<usize> = ranked.iter().take(4).map(|x| x.0).collect();
    shell_sort_by(&mut top4, |a, b| a < b);
    let l0 = chains[top4[0]].1;
    let l1 = chains[top4[1]].1;
    let l2 = chains[top4[2]].1;
    let l3 = chains[top4[3]].1;
    if let (Some(c0), Some(c1), Some(c2), Some(c3)) = (
        intersect_lines(l0, l1),
        intersect_lines(l1, l2),
        intersect_lines(l2, l3),
        intersect_lines(l3, l0),
    ) {
        push_quad_from_px([c0, c1, c2, c3], sw, sh, candidates);
    }

    if ranked.len() >= 5 {
        let top6: Vec<FittedLine> = ranked.iter().take(6).map(|&(i, _)| chains[i].1).collect();
        let mut pairs: Vec<(usize, usize)> = Vec::new();
        for i in 0..top6.len() {
            for j in (i + 1)..top6.len() {
                if line_acute_angle_deg(top6[i], top6[j]) <= 54.0 {
                    pairs.push((i, j));
                }
            }
        }
        for (p1, &(a1, b1)) in pairs.iter().enumerate() {
            for &(a2, b2) in pairs.iter().skip(p1 + 1) {
                if a1 == a2 || a1 == b2 || b1 == a2 || b1 == b2 {
                    continue;
                }
                if let (Some(c0), Some(c1), Some(c2), Some(c3)) = (
                    intersect_lines(top6[a1], top6[a2]),
                    intersect_lines(top6[a1], top6[b2]),
                    intersect_lines(top6[b1], top6[b2]),
                    intersect_lines(top6[b1], top6[a2]),
                ) {
                    push_quad_from_px([c0, c1, c2, c3], sw, sh, candidates);
                }
            }
        }
    }
}

fn generate_contour_candidates(
    closed_rgb: &[Vec<f32>; 3],
    closed_luma: &[f32],
    opened_luma: &[f32],
    sw: usize,
    sh: usize,
    candidates: &mut Vec<Quad>,
) {
    let len = sw * sh;
    let ring = 2usize.max(sw.min(sh) / 40);
    let mut br = Vec::new();
    let mut bg = Vec::new();
    let mut bb = Vec::new();
    let mut strip_r: [Vec<f32>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut strip_g: [Vec<f32>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut strip_b: [Vec<f32>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut cr = Vec::new();
    let mut cg = Vec::new();
    let mut cb = Vec::new();
    let mid_x0 = (sw as f32 * 0.30).floor() as usize;
    let mid_x1 = (sw as f32 * 0.70).ceil() as usize;
    let mid_y0 = (sh as f32 * 0.30).floor() as usize;
    let mid_y1 = (sh as f32 * 0.70).ceil() as usize;

    for y in 0..sh {
        let row = y * sw;
        for x in 0..sw {
            let i = row + x;
            let r = closed_rgb[0][i];
            let g = closed_rgb[1][i];
            let b = closed_rgb[2][i];
            if x < ring || x >= sw - ring || y < ring || y >= sh - ring {
                br.push(r);
                bg.push(g);
                bb.push(b);
                let in_strips = [y < ring, y >= sh - ring, x < ring, x >= sw - ring];
                for (s, &hit) in in_strips.iter().enumerate() {
                    if hit {
                        strip_r[s].push(r);
                        strip_g[s].push(g);
                        strip_b[s].push(b);
                    }
                }
            }
            if x >= mid_x0 && x < mid_x1 && y >= mid_y0 && y < mid_y1 {
                cr.push(r);
                cg.push(g);
                cb.push(b);
            }
        }
    }
    let med_r = histogram_median(&br);
    let med_g = histogram_median(&bg);
    let med_b = histogram_median(&bb);
    let center_rgb = [
        histogram_median(&cr),
        histogram_median(&cg),
        histogram_median(&cb),
    ];

    let mut masks: Vec<Vec<bool>> = Vec::with_capacity(8);
    let mut color_dist = vec![0.0_f32; len];
    let med_rgb = [med_r, med_g, med_b];
    for (i, slot) in color_dist.iter_mut().enumerate() {
        *slot = rgb_dist([closed_rgb[0][i], closed_rgb[1][i], closed_rgb[2][i]], med_rgb);
    }
    let (t_dist, _, _) = otsu_threshold(&color_dist);
    if t_dist >= 14.0 {
        masks.push(color_dist.iter().map(|&d| d >= t_dist).collect());
        if t_dist >= 36.0 {
            let t_low = (t_dist * 0.35).clamp(20.0, 48.0);
            masks.push(color_dist.iter().map(|&d| d >= t_low).collect());
        }
    }

    // For 3-side-clipped scans and multi-background desks, track every uniform strip distinct from center.
    let mut best_strip_rgb = med_rgb;
    let mut best_strip_dist = 0.0_f32;
    let mut best_strip_score = 0.0_f32;
    let mut bg_palette: Vec<[f32; 3]> = Vec::with_capacity(4);
    let center_len = cr.len().max(1) as f32;
    for s in 0..4 {
        let sn = strip_r[s].len();
        if sn == 0 {
            continue;
        }
        let s_rgb = [
            histogram_median(&strip_r[s]),
            histogram_median(&strip_g[s]),
            histogram_median(&strip_b[s]),
        ];
        let d = rgb_dist(s_rgb, center_rgb);
        if d < 20.0 {
            continue;
        }
        let mut s_match = 0usize;
        for k in 0..sn {
            if rgb_dist([strip_r[s][k], strip_g[s][k], strip_b[s][k]], s_rgb) <= 22.0 {
                s_match += 1;
            }
        }
        let uniformity = s_match as f32 / sn as f32;
        if uniformity < 0.60 {
            continue;
        }
        let mut c_match = 0usize;
        for k in 0..cr.len() {
            if rgb_dist([cr[k], cg[k], cb[k]], s_rgb) <= 22.0 {
                c_match += 1;
            }
        }
        let center_hit = c_match as f32 / center_len;
        if d >= 24.0 && center_hit < 0.25 && bg_palette.iter().all(|&p| rgb_dist(p, s_rgb) >= 18.0)
        {
            bg_palette.push(s_rgb);
        }
        let strip_score = d * uniformity * (1.0 - center_hit);
        if strip_score > best_strip_score {
            best_strip_score = strip_score;
            best_strip_dist = d;
            best_strip_rgb = s_rgb;
        }
    }
    if best_strip_dist >= 20.0 {
        let mut bg_dist = vec![0.0_f32; len];
        for (i, slot) in bg_dist.iter_mut().enumerate() {
            *slot = rgb_dist(
                [closed_rgb[0][i], closed_rgb[1][i], closed_rgb[2][i]],
                best_strip_rgb,
            );
        }
        let (t_bg, _, _) = otsu_threshold(&bg_dist);
        if t_bg >= 14.0 {
            masks.push(bg_dist.iter().map(|&d| d >= t_bg).collect());
            if t_bg >= 32.0 {
                let t_bg_low = (t_bg * 0.42).clamp(18.0, 46.0);
                masks.push(bg_dist.iter().map(|&d| d >= t_bg_low).collect());
            }
        }
    }

    if bg_palette.len() >= 2 {
        let mut multi_dist = vec![0.0_f32; len];
        for (i, slot) in multi_dist.iter_mut().enumerate() {
            let px = [closed_rgb[0][i], closed_rgb[1][i], closed_rgb[2][i]];
            let mut min_d = f32::MAX;
            for &proto in &bg_palette {
                min_d = min_d.min(rgb_dist(px, proto));
            }
            *slot = min_d;
        }
        let (t_multi, _, _) = otsu_threshold(&multi_dist);
        if t_multi >= 14.0 {
            masks.push(multi_dist.iter().map(|&d| d >= t_multi).collect());
            if t_multi >= 32.0 {
                let t_low = (t_multi * 0.42).clamp(18.0, 44.0);
                masks.push(multi_dist.iter().map(|&d| d >= t_low).collect());
            }
        }
    }

    // Shadow-invariant log-luma and normalized-chromaticity masks keep heavily shadowed paper unified.
    let mut log_luma = vec![0.0_f32; len];
    for i in 0..len {
        log_luma[i] = (46.0 * (closed_luma[i] + 12.0).ln()).clamp(0.0, 255.0);
    }
    let (t_log, lo_log, hi_log) = otsu_threshold(&log_luma);
    if (hi_log - lo_log).abs() >= 14.0 {
        masks.push(log_luma.iter().map(|&v| v >= t_log).collect());
    }

    let norm_rgb = |c: [f32; 3]| -> [f32; 3] {
        let s = (c[0] + c[1] + c[2]).max(18.0);
        [c[0] / s, c[1] / s, c[2] / s]
    };
    let med_norm = norm_rgb(med_rgb);
    let mut chroma_dist = vec![0.0_f32; len];
    for (i, slot) in chroma_dist.iter_mut().enumerate() {
        let px_norm = norm_rgb([closed_rgb[0][i], closed_rgb[1][i], closed_rgb[2][i]]);
        *slot = (420.0 * rgb_dist(px_norm, med_norm)).clamp(0.0, 255.0);
    }
    let (t_chroma, lo_c, hi_c) = otsu_threshold(&chroma_dist);
    if t_chroma >= 14.0 && (hi_c - lo_c).abs() >= 14.0 {
        masks.push(chroma_dist.iter().map(|&d| d >= t_chroma).collect());
    }

    let (t_bright, lo_b, hi_b) = otsu_threshold(closed_luma);
    if (hi_b - lo_b).abs() >= 18.0 {
        masks.push(closed_luma.iter().map(|&v| v >= t_bright).collect());
        let dark_half: Vec<f32> = closed_luma.iter().copied().filter(|&v| v <= t_bright).collect();
        let (t_dark_split, lo2, hi2) = otsu_threshold(&dark_half);
        if (hi2 - lo2).abs() >= 24.0 && t_dark_split >= 20.0 && t_dark_split <= t_bright - 14.0 {
            masks.push(closed_luma.iter().map(|&v| v >= t_dark_split).collect());
        }
    }

    let (t_dark, lo_d, hi_d) = otsu_threshold(opened_luma);
    if (hi_d - lo_d).abs() >= 18.0 {
        masks.push(opened_luma.iter().map(|&v| v <= t_dark).collect());
        let bright_half: Vec<f32> = opened_luma.iter().copied().filter(|&v| v >= t_dark).collect();
        let (t_bright_split, lo3, hi3) = otsu_threshold(&bright_half);
        if (hi3 - lo3).abs() >= 24.0 && t_bright_split >= t_dark + 14.0 && t_bright_split <= 235.0 {
            masks.push(opened_luma.iter().map(|&v| v <= t_bright_split).collect());
        }
    }

    let total_px = len as f32;
    let fsw = sw as f32;
    let fsh = sh as f32;
    let cx0 = (fsw * 0.25).floor() as usize;
    let cx1 = (fsw * 0.75).ceil() as usize;
    let cy0 = (fsh * 0.25).floor() as usize;
    let cy1 = (fsh * 0.75).ceil() as usize;
    let center_total = ((cx1.saturating_sub(cx0)) * (cy1.saturating_sub(cy0))).max(1) as f32;
    let mut visited = vec![false; len];
    let mut queue = Vec::with_capacity(1024);

    for mask in &masks {
        visited.fill(false);
        let mut comps: Vec<(f32, Vec<(f32, f32)>)> = Vec::new();

        for sy in 0..sh {
            for sx in 0..sw {
                let sidx = sy * sw + sx;
                if !mask[sidx] || visited[sidx] {
                    continue;
                }
                visited[sidx] = true;
                queue.clear();
                queue.push(sidx);

                let mut head = 0usize;
                let mut sum_x = 0.0_f32;
                let mut sum_y = 0.0_f32;
                let mut top_hits = 0usize;
                let mut bot_hits = 0usize;
                let mut left_hits = 0usize;
                let mut right_hits = 0usize;
                let mut center_hits = 0usize;
                let mut boundary: Vec<(f32, f32)> = Vec::new();

                while head < queue.len() {
                    let cur = queue[head];
                    head += 1;
                    let cy = cur / sw;
                    let cx = cur - cy * sw;
                    sum_x += cx as f32;
                    sum_y += cy as f32;
                    if cx >= cx0 && cx < cx1 && cy >= cy0 && cy < cy1 {
                        center_hits += 1;
                    }
                    if cy == 0 {
                        top_hits += 1;
                    }
                    if cy == sh - 1 {
                        bot_hits += 1;
                    }
                    if cx == 0 {
                        left_hits += 1;
                    }
                    if cx == sw - 1 {
                        right_hits += 1;
                    }

                    let mut is_boundary = cx == 0 || cx == sw - 1 || cy == 0 || cy == sh - 1;
                    let nbrs = [
                        cx.checked_sub(1).map(|nx| cy * sw + nx),
                        (cx + 1 < sw).then(|| cy * sw + cx + 1),
                        cy.checked_sub(1).map(|ny| ny * sw + cx),
                        (cy + 1 < sh).then(|| (cy + 1) * sw + cx),
                    ];
                    for nopt in nbrs.into_iter().flatten() {
                        if !mask[nopt] {
                            is_boundary = true;
                        } else if !visited[nopt] {
                            visited[nopt] = true;
                            queue.push(nopt);
                        }
                    }
                    if is_boundary {
                        boundary.push((cx as f32, cy as f32));
                    }
                }

                let count = queue.len();
                let area_frac = count as f32 / total_px;
                if !(0.075..=0.975).contains(&area_frac) || boundary.len() < 8 {
                    continue;
                }

                let covs = [
                    top_hits as f32 / fsw,
                    bot_hits as f32 / fsw,
                    left_hits as f32 / fsh,
                    right_hits as f32 / fsh,
                ];
                let gt50 = covs.iter().filter(|&&c| c > 0.50).count();
                let gt40 = covs.iter().filter(|&&c| c > 0.40).count();
                let center_fill = (center_hits as f32 / center_total).min(1.0);
                let min_cov = covs[0].min(covs[1]).min(covs[2]).min(covs[3]);
                if gt40 == 4 || (gt50 >= 3 && (center_fill < 0.55 || min_cov >= 0.25)) {
                    continue;
                }

                let mx = sum_x / (count as f32 * fsw);
                let my = sum_y / (count as f32 * fsh);
                let dist_center = (dist2(mx - 0.5, my - 0.5) / FRAC_1_SQRT_2).min(1.0);
                let score =
                    count as f32 * (0.55 + 0.45 * center_fill) * (1.0 - 0.35 * dist_center);
                comps.push((score, boundary));
            }
        }

        shell_sort_by(&mut comps, |a, b| a.0 > b.0);
        for (_, boundary) in comps.into_iter().take(2) {
            let hull = convex_hull_px(&boundary);
            if hull.len() < 4 {
                continue;
            }
            if let Some(q_pts) = simplify_hull_to_quad(&hull) {
                push_quad_from_px(q_pts, sw, sh, candidates);
            }
            derive_hull_chain_quads(&hull, sw, sh, candidates);
        }
    }
}

fn analyze_border_substrate(sharp_rgb: &[Vec<f32>; 3], sw: usize, sh: usize) -> BorderSubstrate {
    let inset = 2usize;
    let ring = 3usize.max(sw.min(sh) / 48);
    let x_end = sw.saturating_sub(inset);
    let y_end = sh.saturating_sub(inset);
    let strips = [
        (inset, inset, x_end, (inset + ring).min(sh)),
        (inset, sh.saturating_sub(inset + ring), x_end, y_end),
        (inset, inset, (inset + ring).min(sw), y_end),
        (sw.saturating_sub(inset + ring), inset, x_end, y_end),
    ];

    let mut side_rgb = [[0.0_f32; 3]; 4];
    let mut all_r = Vec::new();
    let mut all_g = Vec::new();
    let mut all_b = Vec::new();
    let mut sr = Vec::new();
    let mut sg = Vec::new();
    let mut sb = Vec::new();
    let mut sl = Vec::new();
    let mut max_side_mad = 0.0_f32;

    for (idx_s, &(sx0, sy0, sx1, sy1)) in strips.iter().enumerate() {
        sr.clear();
        sg.clear();
        sb.clear();
        sl.clear();
        for y in sy0..sy1 {
            let row = y * sw;
            for x in sx0..sx1 {
                let i = row + x;
                let r = sharp_rgb[0][i];
                let g = sharp_rgb[1][i];
                let b = sharp_rgb[2][i];
                sr.push(r);
                sg.push(g);
                sb.push(b);
                sl.push(luma_rgb(r, g, b));
                all_r.push(r);
                all_g.push(g);
                all_b.push(b);
            }
        }
        side_rgb[idx_s] = [histogram_median(&sr), histogram_median(&sg), histogram_median(&sb)];
        let med_l = histogram_median(&sl);
        for v in &mut sl {
            *v = (*v - med_l).abs();
        }
        max_side_mad = max_side_mad.max(histogram_median(&sl));
    }

    let br = histogram_median(&all_r);
    let bg = histogram_median(&all_g);
    let bb = histogram_median(&all_b);
    let border_luma = luma_rgb(br, bg, bb);

    let mut side_spread = 0.0_f32;
    for i in 0..4 {
        for j in (i + 1)..4 {
            let [ar, ag, ab] = side_rgb[i];
            let [br, bg, bb] = side_rgb[j];
            side_spread = side_spread
                .max((ar - br).abs())
                .max((ag - bg).abs())
                .max((ab - bb).abs());
        }
    }

    BorderSubstrate {
        border_rgb: [br, bg, bb],
        border_luma,
        uniform_paper_perimeter: border_luma >= 190.0 && max_side_mad <= 14.0 && side_spread <= 28.0,
    }
}

fn is_full_bleed_document(
    substrate: &BorderSubstrate,
    sharp_rgb: &[Vec<f32>; 3],
    sw: usize,
    sh: usize,
) -> bool {
    if !substrate.uniform_paper_perimeter {
        return false;
    }
    let x0 = ((sw as f32 * 0.06).floor() as usize).clamp(1, sw.saturating_sub(2));
    let x1 = ((sw as f32 * 0.94).ceil() as usize).clamp(x0 + 1, sw.saturating_sub(1));
    let y0 = ((sh as f32 * 0.06).floor() as usize).clamp(1, sh.saturating_sub(2));
    let y1 = ((sh as f32 * 0.94).ceil() as usize).clamp(y0 + 1, sh.saturating_sub(1));

    let mut total = 0usize;
    let mut paper = 0usize;
    let mut ink = 0usize;
    for y in (y0..y1).step_by(2) {
        let row = y * sw;
        for x in (x0..x1).step_by(2) {
            let i = row + x;
            let px = [sharp_rgb[0][i], sharp_rgb[1][i], sharp_rgb[2][i]];
            if rgb_dist(px, substrate.border_rgb) <= 34.0 {
                paper += 1;
            }
            if luma_rgb(px[0], px[1], px[2]) < substrate.border_luma - 36.0 {
                ink += 1;
            }
            total += 1;
        }
    }
    if total == 0 {
        return false;
    }
    let inv = 1.0 / total as f32;
    (paper as f32 * inv) >= 0.40 && (ink as f32 * inv) >= 0.004
}

fn point_in_quad_px(pt: (f32, f32), px: &[(f32, f32); 4]) -> bool {
    for i in 0..4 {
        let a = px[i];
        let b = px[(i + 1) % 4];
        if (b.0 - a.0) * (pt.1 - a.1) - (b.1 - a.1) * (pt.0 - a.0) < -1e-3 {
            return false;
        }
    }
    true
}

#[inline]
fn touches_frame_border(pt: (f32, f32), fw: f32, fh: f32) -> bool {
    pt.0 <= 2.0 || pt.0 >= fw - 2.0 || pt.1 <= 2.0 || pt.1 >= fh - 2.0
}

fn is_doc_like_sample(sample: [f32; 3], in_mean: [f32; 3], out_mean: [f32; 3]) -> bool {
    if rgb_dist(sample, in_mean) < rgb_dist(sample, out_mean) * 0.85 {
        return true;
    }
    let out_dist = rgb_dist(sample, out_mean);
    if out_dist < 18.0 {
        return false;
    }
    let in_l = luma_rgb(in_mean[0], in_mean[1], in_mean[2]);
    let out_l = luma_rgb(out_mean[0], out_mean[1], out_mean[2]);
    let s_l = luma_rgb(sample[0], sample[1], sample[2]);

    // Check whether a shadowed sample lies on the albedo shading ray of the document surface.
    let in_sq = in_mean[0] * in_mean[0] + in_mean[1] * in_mean[1] + in_mean[2] * in_mean[2];
    if out_dist >= 22.0 && in_sq >= 1600.0 {
        let alpha = (sample[0] * in_mean[0] + sample[1] * in_mean[1] + sample[2] * in_mean[2]) / in_sq;
        if (0.30..=1.25).contains(&alpha) {
            let ortho = rgb_dist(sample, [alpha * in_mean[0], alpha * in_mean[1], alpha * in_mean[2]]);
            if ortho <= 26.0 {
                let alpha_out =
                    (out_mean[0] * in_mean[0] + out_mean[1] * in_mean[1] + out_mean[2] * in_mean[2])
                        / in_sq;
                let out_ortho = rgb_dist(
                    out_mean,
                    [alpha_out * in_mean[0], alpha_out * in_mean[1], alpha_out * in_mean[2]],
                );
                if (out_l < 60.0 && s_l > out_l + 20.0) || out_ortho > 16.0 {
                    return true;
                }
            }
        }
    }

    let diff = [
        in_mean[0] - out_mean[0],
        in_mean[1] - out_mean[1],
        in_mean[2] - out_mean[2],
    ];
    let norm_sq = diff[0] * diff[0] + diff[1] * diff[1] + diff[2] * diff[2];
    if norm_sq < 900.0 {
        return false;
    }
    let proj = ((sample[0] - out_mean[0]) * diff[0]
        + (sample[1] - out_mean[1]) * diff[1]
        + (sample[2] - out_mean[2]) * diff[2])
        / norm_sq;
    if proj < 0.25 {
        return false;
    }
    if in_l > out_l + 30.0 && s_l < out_l + 0.30 * (in_l - out_l) {
        return false;
    }
    true
}

#[allow(clippy::too_many_arguments)]
fn evaluate_step_view(
    rgb: &[Vec<f32>; 3],
    sharp_grad: &GradField,
    sw: usize,
    sh: usize,
    px: &[(f32, f32); 4],
    edge_parts: &[f32; 4],
    sample_align: &[[f32; 24]; 4],
    sample_hit: &[[bool; 24]; 4],
    border_clipped_side: &[bool; 4],
    log_lut: &[f32; 256],
) -> f32 {
    const SAMPLES: usize = 24;
    let clipped_count = border_clipped_side.iter().filter(|&&b| b).count();
    if clipped_count >= 3 {
        return 0.0;
    }

    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let mut step_near = [[0.0_f32; 4]; 4 * SAMPLES];
    let mut step_far = [[0.0_f32; 4]; 4 * SAMPLES];
    let mut in_samples = [[0.0_f32; 3]; 4 * SAMPLES];
    let mut out_samples = [[0.0_f32; 3]; 4 * SAMPLES];
    let mut far_samples = [[0.0_f32; 3]; 4 * SAMPLES];
    let mut valid_step = [false; 4 * SAMPLES];
    let mut v_mean = [0.0_f32; 4];
    let mut sum_in = [0.0_f32; 3];
    let mut sum_out = [0.0_f32; 3];
    let mut weight_sum = 0.0_f32;
    let mut valid_cnt = 0usize;

    let mut side_geom = [((0.0_f32, 0.0_f32), (0.0_f32, 0.0_f32), (0.0_f32, 0.0_f32)); 4];

    for e in 0..4 {
        let a = px[e];
        let b = px[(e + 1) % 4];
        let dx = b.0 - a.0;
        let dy = b.1 - a.1;
        let len = dist2(dx, dy).max(1e-6);
        let tx = dx / len;
        let ty = dy / len;
        let nx = ty;
        let ny = -tx;
        side_geom[e] = (a, (tx, ty), (nx, ny));
        if border_clipped_side[e] {
            continue;
        }

        for s in 0..SAMPLES {
            let t = 0.08 + 0.84 * (s as f32 / (SAMPLES - 1) as f32);
            let px_s = a.0 + dx * t;
            let py_s = a.1 + dy * t;
            let in_x = (px_s - nx * 5.0).clamp(0.0, fw);
            let in_y = (py_s - ny * 5.0).clamp(0.0, fh);
            let out_x = (px_s + nx * 5.0).clamp(0.0, fw);
            let out_y = (py_s + ny * 5.0).clamp(0.0, fh);
            let ri = sample_bilinear(&rgb[0], sw, sh, in_x, in_y);
            let gi = sample_bilinear(&rgb[1], sw, sh, in_x, in_y);
            let bi = sample_bilinear(&rgb[2], sw, sh, in_x, in_y);
            let ro = sample_bilinear(&rgb[0], sw, sh, out_x, out_y);
            let go = sample_bilinear(&rgb[1], sw, sh, out_x, out_y);
            let bo = sample_bilinear(&rgb[2], sw, sh, out_x, out_y);
            let k = e * SAMPLES + s;
            in_samples[k] = [ri, gi, bi];
            out_samples[k] = [ro, go, bo];
            if dist2(out_x - px_s, out_y - py_s) < 1.5 {
                continue;
            }
            let far_x = (px_s + nx * 11.0).clamp(0.0, fw);
            let far_y = (py_s + ny * 11.0).clamp(0.0, fh);
            let rf = sample_bilinear(&rgb[0], sw, sh, far_x, far_y);
            let gf = sample_bilinear(&rgb[1], sw, sh, far_x, far_y);
            let bf = sample_bilinear(&rgb[2], sw, sh, far_x, far_y);
            far_samples[k] = [rf, gf, bf];

            let li = log_lut[(luma_rgb(ri, gi, bi).clamp(0.0, 255.0)) as usize];
            let lo = log_lut[(luma_rgb(ro, go, bo).clamp(0.0, 255.0)) as usize];
            let lf = log_lut[(luma_rgb(rf, gf, bf).clamp(0.0, 255.0)) as usize];

            let v_n = [ri - ro, gi - go, bi - bo, li - lo];
            let v_f = [ri - rf, gi - gf, bi - bf, li - lf];
            step_near[k] = v_n;
            step_far[k] = v_f;
            valid_step[k] = true;
            let w = if clipped_count > 0 && rgb_dist([ri, gi, bi], [ro, go, bo]) < 14.0 {
                0.15
            } else {
                1.0
            };
            for c in 0..4 {
                v_mean[c] += v_n[c] * w;
            }
            sum_in[0] += ri * w;
            sum_in[1] += gi * w;
            sum_in[2] += bi * w;
            sum_out[0] += ro * w;
            sum_out[1] += go * w;
            sum_out[2] += bo * w;
            weight_sum += w;
            valid_cnt += 1;
        }
    }

    if valid_cnt < 16 || weight_sum <= 1e-4 {
        return 0.0;
    }
    let inv_w = 1.0 / weight_sum;
    let in_mean = [sum_in[0] * inv_w, sum_in[1] * inv_w, sum_in[2] * inv_w];
    let out_mean = [sum_out[0] * inv_w, sum_out[1] * inv_w, sum_out[2] * inv_w];
    if clipped_count > 0 && rgb_dist(in_mean, out_mean) < 18.0 {
        return 0.0;
    }

    let mut u_norm_sq = 0.0_f32;
    for slot in &mut v_mean {
        *slot *= inv_w;
        u_norm_sq += *slot * *slot;
    }
    if u_norm_sq < 1e-4 {
        return 0.0;
    }
    let u_inv = 1.0 / u_norm_sq.sqrt();
    let u_mean = [
        v_mean[0] * u_inv,
        v_mean[1] * u_inv,
        v_mean[2] * u_inv,
        v_mean[3] * u_inv,
    ];

    let mut side_scores = [0.0_f32; 4];
    let mut step_sum_all = 0.0_f32;
    let mut step_cnt_all = 0usize;
    let mut min_visible_side = f32::INFINITY;
    let border_margin = 6.0_f32.max(0.08 * (sw.min(sh) as f32));

    for e in 0..4 {
        let a = px[e];
        let b = px[(e + 1) % 4];
        let dx = b.0 - a.0;
        let dy = b.1 - a.1;
        let (_, _, (nx, ny)) = side_geom[e];

        if border_clipped_side[e] {
            let mut match_cnt = 0usize;
            for s in 0..SAMPLES {
                let t = 0.08 + 0.84 * (s as f32 / (SAMPLES - 1) as f32);
                let in_x = (a.0 + dx * t - nx * 4.0).clamp(0.0, fw);
                let in_y = (a.1 + dy * t - ny * 4.0).clamp(0.0, fh);
                let sample = [
                    sample_bilinear(&rgb[0], sw, sh, in_x, in_y),
                    sample_bilinear(&rgb[1], sw, sh, in_x, in_y),
                    sample_bilinear(&rgb[2], sw, sh, in_x, in_y),
                ];
                if is_doc_like_sample(sample, in_mean, out_mean) {
                    match_cnt += 1;
                }
            }
            let doc_match = match_cnt as f32 / SAMPLES as f32;
            if doc_match < 0.65 {
                return 0.0;
            }
            side_scores[e] = (0.48 * doc_match).min(0.45);
            continue;
        }

        let partial_clipped = touches_frame_border(a, fw, fh) || touches_frame_border(b, fw, fh);
        let touch_l = a.0 <= 2.0 || b.0 <= 2.0;
        let touch_r = a.0 >= fw - 2.0 || b.0 >= fw - 2.0;
        let touch_t = a.1 <= 2.0 || b.1 <= 2.0;
        let touch_b = a.1 >= fh - 2.0 || b.1 >= fh - 2.0;

        let mut step_sum = 0.0_f32;
        let mut step_cnt = 0usize;
        let mut exposed_align_sum = 0.0_f32;
        let mut exposed_hit_sum = 0.0_f32;
        let mut exposed_step_sum = 0.0_f32;
        let mut exposed_cnt = 0usize;
        let mut border_doc_cnt = 0usize;

        for s in 0..SAMPLES {
            let k = e * SAMPLES + s;
            let t = 0.08 + 0.84 * (s as f32 / (SAMPLES - 1) as f32);
            let px_s = a.0 + dx * t;
            let py_s = a.1 + dy * t;
            let near_touched = partial_clipped
                && ((touch_l && px_s <= border_margin)
                    || (touch_r && px_s >= fw - border_margin)
                    || (touch_t && py_s <= border_margin)
                    || (touch_b && py_s >= fh - border_margin));
            let is_border_doc = near_touched
                && is_doc_like_sample(in_samples[k], in_mean, out_mean)
                && is_doc_like_sample(out_samples[k], in_mean, out_mean)
                && (!valid_step[k] || is_doc_like_sample(far_samples[k], in_mean, out_mean));
            if is_border_doc {
                border_doc_cnt += 1;
            }

            if !valid_step[k] {
                continue;
            }
            let vn = step_near[k];
            let vf = step_far[k];
            let dot_n = vn[0] * u_mean[0] + vn[1] * u_mean[1] + vn[2] * u_mean[2] + vn[3] * u_mean[3];
            let dot_f = vf[0] * u_mean[0] + vf[1] * u_mean[1] + vf[2] * u_mean[2] + vf[3] * u_mean[3];
            let proj_n = dot_n.max(0.0) * 0.5;
            let proj_f = dot_f.max(0.0) * 0.5;
            let proj = 0.20 * proj_n + 0.80 * proj_n.min(proj_f);
            let step_s = proj / (proj + 26.0);
            step_sum += step_s;
            step_cnt += 1;

            if partial_clipped
                && !is_border_doc
                && (!is_doc_like_sample(out_samples[k], in_mean, out_mean)
                    || !is_doc_like_sample(far_samples[k], in_mean, out_mean))
            {
                let proj_exp = proj_n.max(proj_f);
                let step_exp = proj_exp / (proj_exp + 26.0);
                exposed_align_sum += sample_align[e][s];
                exposed_hit_sum += if sample_hit[e][s] { 1.0 } else { 0.0 };
                exposed_step_sum += step_exp;
                exposed_cnt += 1;
            }
        }
        let mean_step_e = if step_cnt > 0 {
            step_sum / step_cnt as f32
        } else {
            0.0
        };
        step_sum_all += step_sum;
        step_cnt_all += step_cnt;
        let mut side_e = edge_parts[e] * (0.15 + 0.85 * mean_step_e);
        if exposed_cnt > 0 {
            let ecnt = exposed_cnt as f32;
            let exposed_edge = 0.65 * (exposed_align_sum / ecnt) + 0.35 * (exposed_hit_sum / ecnt);
            let exposed_step = exposed_step_sum / ecnt;
            let exposed_side = exposed_edge * (0.15 + 0.85 * exposed_step);
            if exposed_cnt >= 4
                && border_doc_cnt >= 5
                && exposed_cnt + border_doc_cnt >= 16
                && exposed_side >= 0.38
            {
                side_e = side_e.max((0.68 * exposed_side + 0.32 * 0.45).min(0.60));
            } else if border_doc_cnt >= 14
                && exposed_cnt >= 2
                && exposed_cnt + border_doc_cnt >= 18
                && exposed_step >= 0.55
                && (exposed_edge >= 0.20 || border_doc_cnt >= 18)
            {
                side_e = side_e.max((0.36 + 0.22 * exposed_step).min(0.56));
            }
        }
        if side_e < min_visible_side {
            min_visible_side = side_e;
        }
        side_scores[e] = side_e;
    }

    let mean_step_all = if step_cnt_all > 0 {
        step_sum_all / step_cnt_all as f32
    } else {
        0.0
    };
    if clipped_count == 0 {
        if min_visible_side < 0.14 || mean_step_all < 0.18 {
            return 0.0;
        }
    } else if min_visible_side < 0.24 || mean_step_all < 0.22 {
        return 0.0;
    }

    let mut min_side = f32::INFINITY;
    let mut second_min_side = f32::INFINITY;
    for &s in &side_scores {
        if s < min_side {
            second_min_side = min_side;
            min_side = s;
        } else if s < second_min_side {
            second_min_side = s;
        }
    }
    let mean_side = (side_scores[0] + side_scores[1] + side_scores[2] + side_scores[3]) * 0.25;
    let boundary_score = 0.50 * mean_side + 0.35 * min_side + 0.15 * second_min_side;

    let mut t_sum = 0.0_f32;
    let fw_m2 = (sw - 2) as f32;
    let fh_m2 = (sh - 2) as f32;

    for e in 0..4 {
        if border_clipped_side[e] {
            continue;
        }
        let a = px[e];
        let b = px[(e + 1) % 4];
        let (_, (tx, ty), (nx, ny)) = side_geom[e];

        for &(base, dir_sign) in &[(a, -1.0_f32), (b, 1.0_f32)] {
            let mut ext_sum = 0.0_f32;
            let mut ext_cnt = 0usize;
            for step_px in [5.0_f32, 10.0, 15.0] {
                let ex = base.0 + dir_sign * step_px * tx;
                let ey = base.1 + dir_sign * step_px * ty;
                if ex < 1.5 || ex > fw_m2 || ey < 1.5 || ey > fh_m2 {
                    continue;
                }
                let out_x = (ex + nx * 5.0).clamp(0.0, fw);
                let out_y = (ey + ny * 5.0).clamp(0.0, fh);
                if dist2(out_x - ex, out_y - ey) < 1.5 {
                    continue;
                }
                let in_x = (ex - nx * 5.0).clamp(0.0, fw);
                let in_y = (ey - ny * 5.0).clamp(0.0, fh);

                let mut best_aligned = 0.0_f32;
                for off in -2isize..=2 {
                    let sx = (ex + nx * off as f32).round() as isize;
                    let sy = (ey + ny * off as f32).round() as isize;
                    if sx < 1 || sx >= (sw - 1) as isize || sy < 1 || sy >= (sh - 1) as isize {
                        continue;
                    }
                    let idx = sy as usize * sw + sx as usize;
                    let m = sharp_grad.mag[idx];
                    if m <= 1e-4 {
                        continue;
                    }
                    let proj = (sharp_grad.gx[idx] * nx + sharp_grad.gy[idx] * ny).abs();
                    let dir_cos = proj / m;
                    if dir_cos >= 0.72 {
                        let aligned = proj * dir_cos;
                        if aligned > best_aligned {
                            best_aligned = aligned;
                        }
                    }
                }
                let align_ext = best_aligned / (best_aligned + 32.0);

                let ri = sample_bilinear(&rgb[0], sw, sh, in_x, in_y);
                let gi = sample_bilinear(&rgb[1], sw, sh, in_x, in_y);
                let bi = sample_bilinear(&rgb[2], sw, sh, in_x, in_y);
                let ro = sample_bilinear(&rgb[0], sw, sh, out_x, out_y);
                let go = sample_bilinear(&rgb[1], sw, sh, out_x, out_y);
                let bo = sample_bilinear(&rgb[2], sw, sh, out_x, out_y);
                let li = log_lut[(luma_rgb(ri, gi, bi).clamp(0.0, 255.0)) as usize];
                let lo = log_lut[(luma_rgb(ro, go, bo).clamp(0.0, 255.0)) as usize];
                let v = [ri - ro, gi - go, bi - bo, li - lo];
                let dot = v[0] * u_mean[0] + v[1] * u_mean[1] + v[2] * u_mean[2] + v[3] * u_mean[3];
                let proj = dot.max(0.0) * 0.5;
                let step_ext = proj / (proj + 26.0);

                ext_sum += align_ext * step_ext;
                ext_cnt += 1;
            }
            if ext_cnt >= 2 {
                let avg_ext = ext_sum / ext_cnt as f32;
                if avg_ext > 0.28 {
                    t_sum += avg_ext - 0.28;
                }
            }
        }
    }

    let t_penalty = (t_sum * 0.14).min(0.30);
    let mut score = (boundary_score - t_penalty).max(0.0);
    if clipped_count > 0 && score > 0.0 {
        let qcx = (px[0].0 + px[1].0 + px[2].0 + px[3].0) * 0.25;
        let qcy = (px[0].1 + px[1].1 + px[2].1 + px[3].1) * 0.25;
        let mut bad_corners = 0usize;
        for &(cx, cy) in px {
            let vx = qcx - cx;
            let vy = qcy - cy;
            let d = dist2(vx, vy).max(1.0);
            let mut corner_bad = false;
            for step_px in [5.0_f32.min(0.08 * d), 8.0_f32.min(0.12 * d)] {
                let sx = (cx + vx * (step_px / d)).clamp(0.0, fw);
                let sy = (cy + vy * (step_px / d)).clamp(0.0, fh);
                let sample = [
                    sample_bilinear(&rgb[0], sw, sh, sx, sy),
                    sample_bilinear(&rgb[1], sw, sh, sx, sy),
                    sample_bilinear(&rgb[2], sw, sh, sx, sy),
                ];
                if !is_doc_like_sample(sample, in_mean, out_mean) {
                    corner_bad = true;
                    break;
                }
            }
            if corner_bad {
                bad_corners += 1;
            }
        }
        if bad_corners >= 2 {
            score *= 0.45;
        } else if bad_corners == 1 {
            score *= 0.72;
        }
    }
    score
}

#[allow(clippy::too_many_arguments)]
fn score_quad(
    q: &Quad,
    sharp_grad: &GradField,
    sharp_rgb: &[Vec<f32>; 3],
    closed_rgb: &[Vec<f32>; 3],
    opened_rgb: &[Vec<f32>; 3],
    closed_luma: &[f32],
    substrate: &BorderSubstrate,
    sw: usize,
    sh: usize,
    log_lut: &[f32; 256],
) -> f32 {
    const SAMPLES: usize = 24;
    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let px = [
        (q[0].x * fw, q[0].y * fh),
        (q[1].x * fw, q[1].y * fh),
        (q[2].x * fw, q[2].y * fh),
        (q[3].x * fw, q[3].y * fh),
    ];

    let area = quad_area(q);
    if substrate.uniform_paper_perimeter && area < 0.88 {
        let mut interior = [(0.0_f32, [0.0_f32; 3]); 25];
        let mut n_in = 0usize;
        for gy in 0..5 {
            let v = 0.20 + 0.15 * gy as f32;
            for gx in 0..5 {
                let u = 0.20 + 0.15 * gx as f32;
                let sx = ((1.0 - v) * ((1.0 - u) * px[0].0 + u * px[1].0)
                    + v * ((1.0 - u) * px[3].0 + u * px[2].0))
                    .clamp(0.0, fw);
                let sy = ((1.0 - v) * ((1.0 - u) * px[0].1 + u * px[1].1)
                    + v * ((1.0 - u) * px[3].1 + u * px[2].1))
                    .clamp(0.0, fh);
                let r = sample_bilinear(&closed_rgb[0], sw, sh, sx, sy);
                let g = sample_bilinear(&closed_rgb[1], sw, sh, sx, sy);
                let b = sample_bilinear(&closed_rgb[2], sw, sh, sx, sy);
                interior[n_in] = (luma_rgb(r, g, b), [r, g, b]);
                n_in += 1;
            }
        }
        for i in 1..n_in {
            let mut j = i;
            while j > 0 && interior[j].0 < interior[j - 1].0 {
                interior.swap(j, j - 1);
                j -= 1;
            }
        }
        let (in_luma, in_surface) = interior[(n_in * 2) / 3];
        let in_border_dist = rgb_dist(in_surface, substrate.border_rgb);
        if in_luma <= substrate.border_luma + 6.0 && in_border_dist < 42.0 {
            return 0.0;
        }

        let mut min_x = px[0].0;
        let mut max_x = px[0].0;
        let mut min_y = px[0].1;
        let mut max_y = px[0].1;
        for &(x, y) in &px[1..] {
            min_x = min_x.min(x);
            max_x = max_x.max(x);
            min_y = min_y.min(y);
            max_y = max_y.max(y);
        }
        let pad = 3usize;
        let gap = 4usize;
        let x_end = sw.saturating_sub(pad);
        let y_end = sh.saturating_sub(pad);
        let qx0 = (min_x.floor() as usize).clamp(pad, x_end);
        let qx1 = (max_x.ceil() as usize).clamp(qx0, x_end);
        let qy0 = (min_y.floor() as usize).clamp(pad, y_end);
        let qy1 = (max_y.ceil() as usize).clamp(qy0, y_end);

        let ext_boxes = [
            (pad, pad, x_end, qy0.saturating_sub(gap)),
            (pad, (qy1 + gap).min(y_end), x_end, y_end),
            (pad, qy0, qx0.saturating_sub(gap), qy1),
            ((qx1 + gap).min(x_end), qy0, x_end, qy1),
        ];
        let mut regions_with_text = 0usize;
        let mut total_strokes = 0usize;
        let mut total_sampled = 0usize;
        for &(rx0, ry0, rx1, ry1) in &ext_boxes {
            if rx1 < rx0 + 8 || ry1 < ry0 + 8 {
                continue;
            }
            let mut sampled = 0usize;
            let mut strokes = 0usize;
            for y in (ry0..ry1).step_by(2) {
                let row = y * sw;
                for x in (rx0..rx1).step_by(2) {
                    let i = row + x;
                    let sl = luma_rgb(sharp_rgb[0][i], sharp_rgb[1][i], sharp_rgb[2][i]);
                    if sl < substrate.border_luma - 45.0
                        && (closed_luma[i] >= substrate.border_luma - 65.0
                            || closed_luma[i] - sl >= 35.0)
                    {
                        strokes += 1;
                    }
                    sampled += 1;
                }
            }
            if sampled > 0 {
                total_sampled += sampled;
                total_strokes += strokes;
                if strokes >= 6 && (strokes as f32 / sampled as f32) >= 0.006 {
                    regions_with_text += 1;
                }
            }
        }
        if regions_with_text >= 2
            || (total_strokes >= 25
                && total_sampled > 0
                && (total_strokes as f32 / total_sampled as f32) >= 0.012)
        {
            return 0.0;
        }
    }

    let mut edge_parts = [0.0_f32; 4];
    let mut sample_align = [[0.0_f32; 24]; 4];
    let mut sample_hit = [[false; 24]; 4];
    let mut border_clipped = [false; 4];

    for e in 0..4 {
        let a = px[e];
        let b = px[(e + 1) % 4];
        let dx = b.0 - a.0;
        let dy = b.1 - a.1;
        let len = dist2(dx, dy).max(1e-6);
        let nx = dy / len;
        let ny = -dx / len;

        let mut align_sum = 0.0_f32;
        let mut hit_sum = 0.0_f32;
        let mut border_cnt = 0usize;

        for s in 0..SAMPLES {
            let t = 0.08 + 0.84 * (s as f32 / (SAMPLES - 1) as f32);
            let px_s = a.0 + dx * t;
            let py_s = a.1 + dy * t;
            if px_s <= 1.5 || px_s >= fw - 1.5 || py_s <= 1.5 || py_s >= fh - 1.5 {
                border_cnt += 1;
            }
            let mut best_aligned = 0.0_f32;
            for off in -2isize..=2 {
                let sx = (px_s + nx * off as f32).round() as isize;
                let sy = (py_s + ny * off as f32).round() as isize;
                if sx < 1 || sx >= (sw - 1) as isize || sy < 1 || sy >= (sh - 1) as isize {
                    continue;
                }
                let idx = sy as usize * sw + sx as usize;
                let m = sharp_grad.mag[idx];
                if m <= 1e-4 {
                    continue;
                }
                let proj = (sharp_grad.gx[idx] * nx + sharp_grad.gy[idx] * ny).abs();
                let dir_cos = proj / m;
                if dir_cos >= 0.72 {
                    let aligned = proj * dir_cos;
                    if aligned > best_aligned {
                        best_aligned = aligned;
                    }
                }
            }
            let align_s = best_aligned / (best_aligned + 32.0);
            sample_align[e][s] = align_s;
            sample_hit[e][s] = best_aligned >= 20.0;
            align_sum += align_s;
            if best_aligned >= 20.0 {
                hit_sum += 1.0;
            }
        }

        let mean_align = align_sum / SAMPLES as f32;
        let cov = hit_sum / SAMPLES as f32;
        edge_parts[e] = 0.65 * mean_align + 0.35 * cov;
        border_clipped[e] = (border_cnt as f32 / SAMPLES as f32) > 0.60;
    }

    let clipped_count = border_clipped.iter().filter(|&&b| b).count();
    if clipped_count >= 1 && area < 0.45 && !point_in_quad_px((fw * 0.5, fh * 0.5), &px) {
        return 0.0;
    }

    let closed_base = evaluate_step_view(
        closed_rgb,
        sharp_grad,
        sw,
        sh,
        &px,
        &edge_parts,
        &sample_align,
        &sample_hit,
        &border_clipped,
        log_lut,
    );
    let opened_base = evaluate_step_view(
        opened_rgb,
        sharp_grad,
        sw,
        sh,
        &px,
        &edge_parts,
        &sample_align,
        &sample_hit,
        &border_clipped,
        log_lut,
    );

    let base = closed_base.max(opened_base);
    if base <= 0.0 {
        return 0.0;
    }

    let area_mod = area.sqrt().sqrt();

    let mut angle_excess = 0.0_f32;
    for i in 0..4 {
        let prev = px[(i + 3) % 4];
        let cur = px[i];
        let next = px[(i + 1) % 4];
        let v1 = (prev.0 - cur.0, prev.1 - cur.1);
        let v2 = (next.0 - cur.0, next.1 - cur.1);
        let len = (dist2(v1.0, v1.1) * dist2(v2.0, v2.1)).max(1e-6);
        let cos_ang = ((v1.0 * v2.0 + v1.1 * v2.1) / len).clamp(-1.0, 1.0);
        let ang_deg = cos_ang.acos() * (180.0 / PI);
        let dev = (ang_deg - 90.0).abs() - 28.0;
        if dev > 0.0 {
            angle_excess += dev / 90.0;
        }
    }
    let angle_mod = (1.0 - 0.10 * angle_excess).max(0.78);

    let cx = (q[0].x + q[1].x + q[2].x + q[3].x) * 0.25;
    let cy = (q[0].y + q[1].y + q[2].y + q[3].y) * 0.25;
    let center_mod = 1.0 - 0.12 * dist2(cx - 0.5, cy - 0.5);

    base * area_mod * angle_mod * center_mod
}

fn refine_quad_edges(q: Quad, sharp_grad: &GradField, sw: usize, sh: usize) -> Option<Quad> {
    const SAMPLES: usize = 28;
    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let px = [
        (q[0].x * fw, q[0].y * fh),
        (q[1].x * fw, q[1].y * fh),
        (q[2].x * fw, q[2].y * fh),
        (q[3].x * fw, q[3].y * fh),
    ];

    let mut refined_lines = [FittedLine {
        nx: 0.0,
        ny: 0.0,
        d: 0.0,
        mid_x: 0.0,
        mid_y: 0.0,
        strength: 0.0,
    }; 4];

    for e in 0..4 {
        let a = px[e];
        let b = px[(e + 1) % 4];
        let dx = b.0 - a.0;
        let dy = b.1 - a.1;
        let len = dist2(dx, dy).max(1e-6);
        let nx = dy / len;
        let ny = -dx / len;
        let base_d = nx * a.0 + ny * a.1;
        let (cnx, cny, cd) = canonicalize_line(nx, ny, base_d);
        let fallback_line = FittedLine {
            nx: cnx,
            ny: cny,
            d: cd,
            mid_x: 0.5 * (a.0 + b.0),
            mid_y: 0.5 * (a.1 + b.1),
            strength: 1.0,
        };

        let mut border_cnt = 0usize;
        for s in 0..SAMPLES {
            let t = 0.10 + 0.80 * (s as f32 / (SAMPLES - 1) as f32);
            let px_s = a.0 + dx * t;
            let py_s = a.1 + dy * t;
            if px_s <= 1.5 || px_s >= fw - 1.5 || py_s <= 1.5 || py_s >= fh - 1.5 {
                border_cnt += 1;
            }
        }
        if (border_cnt as f32 / SAMPLES as f32) > 0.60 {
            refined_lines[e] = fallback_line;
            continue;
        }

        let partially_clipped =
            touches_frame_border(a, fw, fh) || touches_frame_border(b, fw, fh);
        let mut snaps: Vec<(f32, f32, f32, f32, f32)> = Vec::with_capacity(SAMPLES);
        for s in 0..SAMPLES {
            let t = 0.10 + 0.80 * (s as f32 / (SAMPLES - 1) as f32);
            let px_s = a.0 + dx * t;
            let py_s = a.1 + dy * t;
            let mut best_d = 0.0_f32;
            let mut best_proj = 0.0_f32;
            let mut best_x = px_s;
            let mut best_y = py_s;

            for step_i in -8isize..=8 {
                let d_off = step_i as f32 * 0.5;
                let sx = px_s + nx * d_off;
                let sy = py_s + ny * d_off;
                if sx < 1.0 || sx > (sw - 2) as f32 || sy < 1.0 || sy > (sh - 2) as f32 {
                    continue;
                }
                let gx = sample_bilinear(&sharp_grad.gx, sw, sh, sx, sy);
                let gy = sample_bilinear(&sharp_grad.gy, sw, sh, sx, sy);
                let m = dist2(gx, gy);
                if m <= 1e-4 {
                    continue;
                }
                let proj = (gx * nx + gy * ny).abs();
                let dir_cos = proj / m;
                if dir_cos >= 0.75 && proj >= 18.0 && proj > best_proj {
                    best_proj = proj;
                    best_d = d_off;
                    best_x = sx;
                    best_y = sy;
                }
            }
            if best_proj > 0.0 {
                snaps.push((best_d, best_x, best_y, best_proj, t));
            }
        }

        if snaps.len() < 10 {
            refined_lines[e] = fallback_line;
            continue;
        }
        let mut ds: Vec<f32> = snaps.iter().map(|s| s.0).collect();
        shell_sort_by(&mut ds, |a, b| a < b);
        let med_d = ds[ds.len() / 2];

        let mut t_min = 1.0_f32;
        let mut t_max = 0.0_f32;
        let inliers: Vec<(f32, f32, f32)> = snaps
            .iter()
            .filter(|s| (s.0 - med_d).abs() <= 1.5)
            .map(|s| {
                t_min = t_min.min(s.4);
                t_max = t_max.max(s.4);
                (s.1, s.2, 0.5 + 0.5 * (s.3 / (s.3 + 60.0)))
            })
            .collect();
        if inliers.len() >= 10 && (!partially_clipped || t_max - t_min >= 0.45) {
            refined_lines[e] = fit_tls_line(&inliers, nx, ny).unwrap_or(fallback_line);
        } else {
            refined_lines[e] = fallback_line;
        }
    }

    let c0 = intersect_lines(refined_lines[3], refined_lines[0])?;
    let c1 = intersect_lines(refined_lines[0], refined_lines[1])?;
    let c2 = intersect_lines(refined_lines[1], refined_lines[2])?;
    let c3 = intersect_lines(refined_lines[2], refined_lines[3])?;

    let mut out = Vec::with_capacity(1);
    push_quad_from_px([c0, c1, c2, c3], sw, sh, &mut out);
    out.into_iter().next()
}

// Shifts non-frame-clipped refined edges inward by ~1.15 detection px to clear the 50/50 paper-desk transition.
fn inset_non_clipped_quad_edges(q: Quad, sw: usize, sh: usize) -> Quad {
    let fw = (sw - 1) as f32;
    let fh = (sh - 1) as f32;
    let px = [
        (q[0].x * fw, q[0].y * fh),
        (q[1].x * fw, q[1].y * fh),
        (q[2].x * fw, q[2].y * fh),
        (q[3].x * fw, q[3].y * fh),
    ];
    let cx = (px[0].0 + px[1].0 + px[2].0 + px[3].0) * 0.25;
    let cy = (px[0].1 + px[1].1 + px[2].1 + px[3].1) * 0.25;
    let mut lines = [FittedLine {
        nx: 0.0,
        ny: 0.0,
        d: 0.0,
        mid_x: 0.0,
        mid_y: 0.0,
        strength: 1.0,
    }; 4];
    let mut shifted_any = false;

    for e in 0..4 {
        let a = px[e];
        let b = px[(e + 1) % 4];
        let dx = b.0 - a.0;
        let dy = b.1 - a.1;
        let len = dist2(dx, dy).max(1e-6);
        let mut nx = dy / len;
        let mut ny = -dx / len;
        if (cx - a.0) * nx + (cy - a.1) * ny < 0.0 {
            nx = -nx;
            ny = -ny;
        }
        let mut border_hits = 0usize;
        for s in 0..16 {
            let t = 0.08 + 0.84 * (s as f32 / 15.0);
            let sx = a.0 + dx * t;
            let sy = a.1 + dy * t;
            if sx <= 1.5 || sx >= fw - 1.5 || sy <= 1.5 || sy >= fh - 1.5 {
                border_hits += 1;
            }
        }
        let is_clipped = border_hits >= 10;
        let shift = if is_clipped { 0.0 } else { 1.15_f32 };
        if shift > 0.0 {
            shifted_any = true;
        }
        let d = nx * a.0 + ny * a.1 + shift;
        let (cnx, cny, cd) = canonicalize_line(nx, ny, d);
        lines[e] = FittedLine {
            nx: cnx,
            ny: cny,
            d: cd,
            mid_x: 0.5 * (a.0 + b.0),
            mid_y: 0.5 * (a.1 + b.1),
            strength: 1.0,
        };
    }

    if !shifted_any {
        return q;
    }
    let (Some(c0), Some(c1), Some(c2), Some(c3)) = (
        intersect_lines(lines[3], lines[0]),
        intersect_lines(lines[0], lines[1]),
        intersect_lines(lines[1], lines[2]),
        intersect_lines(lines[2], lines[3]),
    ) else {
        return q;
    };
    let mut out = Vec::with_capacity(1);
    push_quad_from_px([c0, c1, c2, c3], sw, sh, &mut out);
    out.into_iter().next().unwrap_or(q)
}

pub fn detect_document_corners(rgba: &[u8], width: u32, height: u32) -> (Quad, DetectionConfidence) {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
        .unwrap_or(usize::MAX);
    if width < 16 || height < 16 || rgba.len() < expected {
        return (create_inset_quad(0.0), DetectionConfidence::Fallback);
    }

    let src_w = width as usize;
    let src_h = height as usize;
    let peak = width.max(height);
    let (sw, sh) = if peak <= DETECTION_MAX_DIM {
        (src_w, src_h)
    } else {
        let scale = DETECTION_MAX_DIM as f32 / peak as f32;
        (
            ((src_w as f32 * scale).round() as usize).max(16),
            ((src_h as f32 * scale).round() as usize).max(16),
        )
    };

    let base_rgb = downsample_area_rgb(rgba, src_w, src_h, sw, sh);
    let sharp_rgb = [
        blur_separable_3x3(&base_rgb[0], sw, sh),
        blur_separable_3x3(&base_rgb[1], sw, sh),
        blur_separable_3x3(&base_rgb[2], sw, sh),
    ];
    drop(base_rgb);

    let r_morph = (sw.min(sh) / 72).clamp(2, 3);
    let closed_rgb = morph_close_rgb(&sharp_rgb, sw, sh, r_morph);
    let opened_rgb = morph_open_rgb(&sharp_rgb, sw, sh, r_morph);

    let len = sw * sh;
    let mut closed_luma = Vec::with_capacity(len);
    let mut opened_luma = Vec::with_capacity(len);
    for i in 0..len {
        closed_luma.push(luma_rgb(closed_rgb[0][i], closed_rgb[1][i], closed_rgb[2][i]));
        opened_luma.push(luma_rgb(opened_rgb[0][i], opened_rgb[1][i], opened_rgb[2][i]));
    }

    let mut log_lut = [0.0_f32; 256];
    for (i, slot) in log_lut.iter_mut().enumerate() {
        *slot = 75.0 * (i as f32 + 18.0).ln();
    }

    let sharp_grad = compute_color_gradient(&sharp_rgb, sw, sh, &log_lut);
    let closed_grad = compute_color_gradient(&closed_rgb, sw, sh, &log_lut);
    let opened_grad = compute_color_gradient(&opened_rgb, sw, sh, &log_lut);

    let sharp_edges = extract_hysteresis_edges(&sharp_grad, sw, sh);
    let closed_edges = extract_hysteresis_edges(&closed_grad, sw, sh);
    let opened_edges = extract_hysteresis_edges(&opened_grad, sw, sh);
    drop(closed_grad);
    drop(opened_grad);

    let mut raw_candidates: Vec<Quad> = Vec::new();
    generate_hough_candidates([&closed_edges, &opened_edges, &sharp_edges], sw, sh, &mut raw_candidates);
    generate_contour_candidates(&closed_rgb, &closed_luma, &opened_luma, sw, sh, &mut raw_candidates);

    let mut candidates: Vec<Quad> = Vec::with_capacity(raw_candidates.len());
    for cand in raw_candidates {
        let dup = candidates.iter().any(|existing| {
            (0..4).all(|i| {
                (existing[i].x - cand[i].x).abs() < 0.005 && (existing[i].y - cand[i].y).abs() < 0.005
            })
        });
        if !dup {
            candidates.push(cand);
        }
    }

    let substrate = analyze_border_substrate(&sharp_rgb, sw, sh);
    let mut best_quad: Option<Quad> = None;
    let mut best_score = 0.0_f32;
    for cand in candidates {
        let score = score_quad(
            &cand,
            &sharp_grad,
            &sharp_rgb,
            &closed_rgb,
            &opened_rgb,
            &closed_luma,
            &substrate,
            sw,
            sh,
            &log_lut,
        );
        if score > best_score {
            best_score = score;
            best_quad = Some(cand);
        }
    }

    let Some(winner) = best_quad else {
        if is_full_bleed_document(&substrate, &sharp_rgb, sw, sh) {
            return (create_inset_quad(0.0), DetectionConfidence::Detected);
        }
        return (create_inset_quad(0.0), DetectionConfidence::Fallback);
    };
    if best_score < 0.22 {
        if is_full_bleed_document(&substrate, &sharp_rgb, sw, sh) {
            return (create_inset_quad(0.0), DetectionConfidence::Detected);
        }
        return (create_inset_quad(0.0), DetectionConfidence::Fallback);
    }

    let final_quad = if let Some(refined) = refine_quad_edges(winner, &sharp_grad, sw, sh) {
        let refined_score = score_quad(
            &refined,
            &sharp_grad,
            &sharp_rgb,
            &closed_rgb,
            &opened_rgb,
            &closed_luma,
            &substrate,
            sw,
            sh,
            &log_lut,
        );
        if refined_score >= best_score * 0.98 {
            refined
        } else {
            winner
        }
    } else {
        winner
    };

    (
        inset_non_clipped_quad_edges(final_quad, sw, sh),
        DetectionConfidence::Detected,
    )
}

#[inline(always)]
fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline(always)]
fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn is_quad_edge_clipped(quad: Quad) -> bool {
    const EPS: f32 = 0.012;
    for i in 0..4 {
        let a = quad[i];
        let b = quad[(i + 1) % 4];
        if (a.x <= EPS && b.x <= EPS)
            || (a.x >= 1.0 - EPS && b.x >= 1.0 - EPS)
            || (a.y <= EPS && b.y <= EPS)
            || (a.y >= 1.0 - EPS && b.y >= 1.0 - EPS)
        {
            return true;
        }
    }
    false
}

fn zhang_he_single_anchor(
    m1: [f64; 3],
    m2: [f64; 3],
    m3: [f64; 3],
    m4: [f64; 3],
    peak: f64,
) -> Option<(f64, f64)> {
    let c14 = cross3(m1, m4);
    let den2 = dot3(cross3(m2, m4), m3);
    let den3 = dot3(cross3(m3, m4), m2);
    if den2.abs() < 1e-9 || den3.abs() < 1e-9 {
        return None;
    }
    let k2 = dot3(c14, m3) / den2;
    let k3 = dot3(c14, m2) / den3;
    if !(0.15..=6.5).contains(&k2) || !(0.15..=6.5).contains(&k3) {
        return None;
    }

    let n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 - 1.0];
    let n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 - 1.0];
    let persp = n2[2].abs().max(n3[2].abs());

    let f_prior = 0.85 * peak;
    let mut f_sq = f_prior * f_prior;
    let prod = (n2[2] * n3[2]).abs();
    if n2[2].abs() > 0.08 && n3[2].abs() > 0.08 && prod > 0.015 {
        let f_sq_est = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
        let f_min = 0.55 * peak;
        let f_max = 1.90 * peak;
        if f_sq_est >= f_min * f_min && f_sq_est <= f_max * f_max {
            let conf = ((prod - 0.015) / 0.035).clamp(0.0, 1.0);
            f_sq = conf * f_sq_est + (1.0 - conf) * f_sq;
        }
    }

    let num = n2[0] * n2[0] + n2[1] * n2[1] + f_sq * n2[2] * n2[2];
    let den = n3[0] * n3[0] + n3[1] * n3[1] + f_sq * n3[2] * n3[2];
    if num <= 1e-9 || den <= 1e-9 {
        return None;
    }
    Some(((num / den).sqrt(), persp))
}

// 4-anchor stabilized Zhang & He (2004) 3D aspect-ratio recovery with frame-clipped guard.
fn estimate_projective_aspect_ratio(src_w: u32, src_h: u32, quad: Quad, naive_r: f64) -> f64 {
    if is_quad_edge_clipped(quad) {
        return naive_r;
    }

    let sw = src_w as f64;
    let sh = src_h as f64;
    let cx = sw * 0.5;
    let cy = sh * 0.5;
    let peak = src_w.max(src_h) as f64;

    let pts = [
        [quad[0].x as f64 * sw - cx, quad[0].y as f64 * sh - cy, 1.0],
        [quad[1].x as f64 * sw - cx, quad[1].y as f64 * sh - cy, 1.0],
        [quad[2].x as f64 * sw - cx, quad[2].y as f64 * sh - cy, 1.0],
        [quad[3].x as f64 * sw - cx, quad[3].y as f64 * sh - cy, 1.0],
    ];

    // Evaluate from all 4 corner anchors (rotating TL->TR->BR->BL) and normalize every estimate to W/H.
    let anchors = [
        (0, 1, 3, 2, false),
        (1, 2, 0, 3, true),
        (2, 3, 1, 0, false),
        (3, 0, 2, 1, true),
    ];
    let mut ars = [0.0_f64; 4];
    let mut persps = [0.0_f64; 4];
    let mut valid = 0usize;
    for (i1, i2, i3, i4, invert) in anchors {
        if let Some((raw_ar, p)) =
            zhang_he_single_anchor(pts[i1], pts[i2], pts[i3], pts[i4], peak)
        {
            let ar = if invert { 1.0 / raw_ar } else { raw_ar };
            if ar.is_finite() && ar > 0.05 && ar < 20.0 {
                ars[valid] = ar;
                persps[valid] = p;
                valid += 1;
            }
        }
    }
    if valid < 2 {
        return naive_r;
    }

    let ar_slice = &mut ars[..valid];
    let p_slice = &mut persps[..valid];
    shell_sort_by(ar_slice, |a, b| a < b);
    shell_sort_by(p_slice, |a, b| a < b);

    let (ar_med, persp_med) = match valid {
        2 | 4 => (
            (ar_slice[valid / 2 - 1] * ar_slice[valid / 2]).sqrt(),
            0.5 * (p_slice[valid / 2 - 1] + p_slice[valid / 2]),
        ),
        _ => (ar_slice[valid / 2], p_slice[valid / 2]),
    };
    if persp_med < 0.055 {
        return naive_r;
    }

    let spread = (ar_slice[valid - 1] - ar_slice[0]) / ar_med.max(1e-6);
    let consistency = 1.0 - ((spread - 0.06) / 0.24).clamp(0.0, 1.0);
    let blend = ((persp_med - 0.055) / 0.075).clamp(0.0, 1.0) * consistency;
    let ar_out = naive_r * (1.0 - blend) + ar_med * blend;
    ar_out.clamp(naive_r * 0.42, naive_r * 2.40)
}

pub fn compute_output_dimensions(src_w: u32, src_h: u32, quad: Quad, max_dim: u32) -> (u32, u32) {
    let [tl, tr, br, bl] = quad;
    let sw = src_w as f64;
    let sh = src_h as f64;
    let top_w = ((tr.x - tl.x) as f64 * sw).hypot((tr.y - tl.y) as f64 * sh);
    let bot_w = ((br.x - bl.x) as f64 * sw).hypot((br.y - bl.y) as f64 * sh);
    let left_h = ((bl.x - tl.x) as f64 * sw).hypot((bl.y - tl.y) as f64 * sh);
    let right_h = ((br.x - tr.x) as f64 * sw).hypot((br.y - tr.y) as f64 * sh);

    let w_raw = top_w.max(bot_w);
    let h_raw = left_h.max(right_h);
    let naive_r = w_raw / h_raw.max(1e-6);
    let ar = estimate_projective_aspect_ratio(src_w, src_h, quad, naive_r);

    let (mut wf, mut hf) = if ar < naive_r {
        (w_raw, w_raw / ar)
    } else {
        (h_raw * ar, h_raw)
    };

    let peak = wf.max(hf);
    if max_dim > 0 && peak > max_dim as f64 {
        let ratio = max_dim as f64 / peak;
        wf *= ratio;
        hf *= ratio;
    }
    ((wf.round() as u32).max(64), (hf.round() as u32).max(64))
}

pub fn solve_homography(from: &Quad, to: &Quad) -> [f64; 9] {
    let mut a = [[0.0_f64; 8]; 8];
    let mut b = [0.0_f64; 8];

    for i in 0..4 {
        let x = from[i].x as f64;
        let y = from[i].y as f64;
        let u = to[i].x as f64;
        let v = to[i].y as f64;
        a[i * 2] = [x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y];
        b[i * 2] = u;
        a[i * 2 + 1] = [0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y];
        b[i * 2 + 1] = v;
    }

    const N: usize = 8;
    for col in 0..N {
        let mut pivot_row = col;
        let mut max_val = a[col][col].abs();
        for (r, row) in a.iter().enumerate().skip(col + 1) {
            let val = row[col].abs();
            if val > max_val {
                max_val = val;
                pivot_row = r;
            }
        }
        if pivot_row != col {
            a.swap(col, pivot_row);
            b.swap(col, pivot_row);
        }
        let pivot = a[col][col];
        if pivot.abs() < 1e-12 {
            return [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];
        }
        for r in (col + 1)..N {
            let factor = a[r][col] / pivot;
            let pivot_row_vals = a[col];
            for (dst, &src) in a[r][col..N].iter_mut().zip(&pivot_row_vals[col..N]) {
                *dst -= factor * src;
            }
            b[r] -= factor * b[col];
        }
    }

    let mut h = [0.0_f64; 9];
    h[8] = 1.0;
    for r in (0..N).rev() {
        let mut sum = b[r];
        for c in (r + 1)..N {
            sum -= a[r][c] * h[c];
        }
        h[r] = sum / a[r][r];
    }
    h
}

#[inline(always)]
fn catmull_rom_weights(t: f32) -> [f32; 4] {
    let t2 = t * t;
    let t3 = t2 * t;
    [
        -0.5 * t + t2 - 0.5 * t3,
        1.0 - 2.5 * t2 + 1.5 * t3,
        0.5 * t + 2.0 * t2 - 1.5 * t3,
        -0.5 * t2 + 0.5 * t3,
    ]
}

pub fn warp_perspective(
    src_rgba: &[u8],
    src_w: u32,
    src_h: u32,
    quad: Quad,
    out_w: u32,
    out_h: u32,
) -> Result<Vec<u8>, &'static str> {
    if src_w == 0 || src_h == 0 || out_w == 0 || out_h == 0 {
        return Err("Dimensions must be positive");
    }
    let expected = (src_w as usize)
        .checked_mul(src_h as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or("Source dimensions overflow")?;
    if src_rgba.len() < expected {
        return Err("Source RGBA slice is too small");
    }

    let out_len = (out_w as usize)
        .checked_mul(out_h as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or("Output dimensions overflow")?;

    let dst_quad: Quad = [
        Point::new(0.0, 0.0),
        Point::new((out_w - 1) as f32, 0.0),
        Point::new((out_w - 1) as f32, (out_h - 1) as f32),
        Point::new(0.0, (out_h - 1) as f32),
    ];
    let sw_m1 = (src_w - 1) as f32;
    let sh_m1 = (src_h - 1) as f32;
    let src_px_quad: Quad = [
        Point::new(quad[0].x * sw_m1, quad[0].y * sh_m1),
        Point::new(quad[1].x * sw_m1, quad[1].y * sh_m1),
        Point::new(quad[2].x * sw_m1, quad[2].y * sh_m1),
        Point::new(quad[3].x * sw_m1, quad[3].y * sh_m1),
    ];

    let h = solve_homography(&dst_quad, &src_px_quad);
    let mut out = vec![255u8; out_len];
    let sw_u = src_w as usize;
    let sh_u = src_h as usize;
    let max_x = sw_u - 1;
    let max_y = sh_u - 1;
    let interior_limit_x = if sw_u >= 4 { (sw_u - 2) as f64 } else { -1.0 };
    let interior_limit_y = if sh_u >= 4 { (sh_u - 2) as f64 } else { -1.0 };
    let row_stride = sw_u * 4;

    for dy in 0..out_h {
        let dy_f = dy as f64;
        let row_x = h[1] * dy_f + h[2];
        let row_y = h[4] * dy_f + h[5];
        let row_d = h[7] * dy_f + 1.0;
        let out_row_base = (dy * out_w) as usize;
        let on_rim_y = dy == 0 || dy + 1 == out_h;
        for dx in 0..out_w {
            let dx_f = dx as f64;
            let inv_d = 1.0 / (h[6] * dx_f + row_d);
            let sx = (h[0] * dx_f + row_x) * inv_d;
            let sy = (h[3] * dx_f + row_y) * inv_d;
            let on_rim = on_rim_y || dx == 0 || dx + 1 == out_w;

            // Use non-ringing bilinear on the 1px outer rim so Catmull-Rom negative lobes never bleed desk borders.
            let (r_val, g_val, b_val) = if on_rim {
                let cx = sx.clamp(0.0, max_x as f64);
                let cy = sy.clamp(0.0, max_y as f64);
                let x0 = (cx.floor() as usize).min(max_x);
                let y0 = (cy.floor() as usize).min(max_y);
                let x1 = (x0 + 1).min(max_x);
                let y1 = (y0 + 1).min(max_y);
                let fx = (cx - x0 as f64) as f32;
                let fy = (cy - y0 as f64) as f32;
                let i00 = y0 * row_stride + x0 * 4;
                let i10 = y0 * row_stride + x1 * 4;
                let i01 = y1 * row_stride + x0 * 4;
                let i11 = y1 * row_stride + x1 * 4;
                let lerp = |c: usize| {
                    let top = src_rgba[i00 + c] as f32 * (1.0 - fx) + src_rgba[i10 + c] as f32 * fx;
                    let bot = src_rgba[i01 + c] as f32 * (1.0 - fx) + src_rgba[i11 + c] as f32 * fx;
                    top * (1.0 - fy) + bot * fy
                };
                (lerp(0), lerp(1), lerp(2))
            } else if sx >= 1.0
                && sx < interior_limit_x
                && sy >= 1.0
                && sy < interior_limit_y
            {
                let x0 = sx.floor() as usize;
                let y0 = sy.floor() as usize;
                let wx = catmull_rom_weights((sx - x0 as f64) as f32);
                let wy = catmull_rom_weights((sy - y0 as f64) as f32);
                let base0 = (y0 - 1) * row_stride + (x0 - 1) * 4;

                let mut sr = 0.0_f32;
                let mut sg = 0.0_f32;
                let mut sb = 0.0_f32;
                for (ry, &wy_k) in wy.iter().enumerate() {
                    let row_ptr = base0 + ry * row_stride;
                    let row = &src_rgba[row_ptr..row_ptr + 16];
                    let rr = row[0] as f32 * wx[0]
                        + row[4] as f32 * wx[1]
                        + row[8] as f32 * wx[2]
                        + row[12] as f32 * wx[3];
                    let gg = row[1] as f32 * wx[0]
                        + row[5] as f32 * wx[1]
                        + row[9] as f32 * wx[2]
                        + row[13] as f32 * wx[3];
                    let bb = row[2] as f32 * wx[0]
                        + row[6] as f32 * wx[1]
                        + row[10] as f32 * wx[2]
                        + row[14] as f32 * wx[3];
                    sr += rr * wy_k;
                    sg += gg * wy_k;
                    sb += bb * wy_k;
                }
                (sr, sg, sb)
            } else {
                let cx = sx.clamp(0.0, max_x as f64);
                let cy = sy.clamp(0.0, max_y as f64);
                let x0 = (cx.floor() as usize).min(max_x);
                let y0 = (cy.floor() as usize).min(max_y);
                let wx = catmull_rom_weights((cx - x0 as f64).clamp(0.0, 1.0) as f32);
                let wy = catmull_rom_weights((cy - y0 as f64).clamp(0.0, 1.0) as f32);
                let xs = [
                    x0.saturating_sub(1),
                    x0,
                    (x0 + 1).min(max_x),
                    (x0 + 2).min(max_x),
                ];
                let ys = [
                    y0.saturating_sub(1),
                    y0,
                    (y0 + 1).min(max_y),
                    (y0 + 2).min(max_y),
                ];

                let mut sr = 0.0_f32;
                let mut sg = 0.0_f32;
                let mut sb = 0.0_f32;
                for (ry, &yy) in ys.iter().enumerate() {
                    let row_ptr = yy * row_stride;
                    let i0 = row_ptr + xs[0] * 4;
                    let i1 = row_ptr + xs[1] * 4;
                    let i2 = row_ptr + xs[2] * 4;
                    let i3 = row_ptr + xs[3] * 4;
                    let rr = src_rgba[i0] as f32 * wx[0]
                        + src_rgba[i1] as f32 * wx[1]
                        + src_rgba[i2] as f32 * wx[2]
                        + src_rgba[i3] as f32 * wx[3];
                    let gg = src_rgba[i0 + 1] as f32 * wx[0]
                        + src_rgba[i1 + 1] as f32 * wx[1]
                        + src_rgba[i2 + 1] as f32 * wx[2]
                        + src_rgba[i3 + 1] as f32 * wx[3];
                    let bb = src_rgba[i0 + 2] as f32 * wx[0]
                        + src_rgba[i1 + 2] as f32 * wx[1]
                        + src_rgba[i2 + 2] as f32 * wx[2]
                        + src_rgba[i3 + 2] as f32 * wx[3];
                    sr += rr * wy[ry];
                    sg += gg * wy[ry];
                    sb += bb * wy[ry];
                }
                (sr, sg, sb)
            };

            let out_idx = (out_row_base + dx as usize) * 4;
            out[out_idx] = (r_val + 0.5).clamp(0.0, 255.0) as u8;
            out[out_idx + 1] = (g_val + 0.5).clamp(0.0, 255.0) as u8;
            out[out_idx + 2] = (b_val + 0.5).clamp(0.0, 255.0) as u8;
            out[out_idx + 3] = 255;
        }
    }

    Ok(out)
}

pub fn split_book_spread_quads(quad: Quad) -> (Quad, Quad) {
    let [tl, tr, br, bl] = quad;
    let top_mid = Point::new((tl.x + tr.x) * 0.5, (tl.y + tr.y) * 0.5);
    let bot_mid = Point::new((bl.x + br.x) * 0.5, (bl.y + br.y) * 0.5);
    ([tl, top_mid, bot_mid, bl], [top_mid, tr, br, bot_mid])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_shuffled_corners_clockwise_tl_tr_br_bl() {
        let shuffled = [
            Point::new(0.85, 0.90),
            Point::new(0.15, 0.12),
            Point::new(0.12, 0.88),
            Point::new(0.82, 0.14),
        ];
        let ordered = order_corners(&shuffled).expect("4 points");
        assert_eq!(ordered[0], Point::new(0.15, 0.12));
        assert_eq!(ordered[1], Point::new(0.82, 0.14));
        assert_eq!(ordered[2], Point::new(0.85, 0.90));
        assert_eq!(ordered[3], Point::new(0.12, 0.88));
    }

    #[test]
    fn detects_contrasting_document_and_falls_back_on_blank() {
        let w = 200u32;
        let h = 240u32;
        let mut rgba = vec![34u8; (w * h * 4) as usize];
        for px in rgba.as_chunks_mut::<4>().0 {
            px[0] = 38;
            px[1] = 32;
            px[2] = 28;
            px[3] = 255;
        }
        for y in 40..200 {
            for x in 34..166 {
                let idx = ((y * w + x) * 4) as usize;
                rgba[idx] = 248;
                rgba[idx + 1] = 246;
                rgba[idx + 2] = 240;
            }
        }
        let (corners, confidence) = detect_document_corners(&rgba, w, h);
        assert_eq!(confidence, DetectionConfidence::Detected);
        assert!((corners[0].x - 34.0 / w as f32).abs() < 0.08);
        assert!((corners[0].y - 40.0 / h as f32).abs() < 0.08);

        let blank = vec![200u8; (w * h * 4) as usize];
        let (fb_corners, fb_conf) = detect_document_corners(&blank, w, h);
        assert_eq!(fb_conf, DetectionConfidence::Fallback);
        assert_eq!(fb_corners, create_inset_quad(0.0));
    }

    #[test]
    fn perspective_warp_maps_inner_document_colors() {
        let w = 80u32;
        let h = 80u32;
        let mut rgba = vec![20u8; (w * h * 4) as usize];
        for y in 20..60 {
            for x in 20..60 {
                let idx = ((y * w + x) * 4) as usize;
                rgba[idx] = 245;
                rgba[idx + 1] = 245;
                rgba[idx + 2] = 245;
            }
        }
        let quad = [
            Point::new(22.0 / 79.0, 22.0 / 79.0),
            Point::new(57.0 / 79.0, 22.0 / 79.0),
            Point::new(57.0 / 79.0, 57.0 / 79.0),
            Point::new(22.0 / 79.0, 57.0 / 79.0),
        ];
        let warped = warp_perspective(&rgba, w, h, quad, 32, 32).expect("warp ok");
        assert!(warped[0] > 235);
        assert!(warped[((16 * 32 + 16) * 4) as usize] > 235);
    }

    #[test]
    fn splits_book_spread_in_half() {
        let q = create_inset_quad(0.1);
        let (left, right) = split_book_spread_quads(q);
        assert!((left[1].x - 0.5).abs() < 1e-6);
        assert!((right[0].x - 0.5).abs() < 1e-6);
        assert!((left[2].x - 0.5).abs() < 1e-6);
        assert!((right[3].x - 0.5).abs() < 1e-6);
    }

    fn make_canvas(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let mut rgba = vec![255u8; (w * h * 4) as usize];
        for px in rgba.as_chunks_mut::<4>().0 {
            px[0] = rgb[0];
            px[1] = rgb[1];
            px[2] = rgb[2];
            px[3] = 255;
        }
        rgba
    }

    fn point_in_convex_quad_px(x: f32, y: f32, q_px: [(f32, f32); 4]) -> bool {
        for i in 0..4 {
            let a = q_px[i];
            let b = q_px[(i + 1) % 4];
            if (b.0 - a.0) * (y - a.1) - (b.1 - a.1) * (x - a.0) < 0.0 {
                return false;
            }
        }
        true
    }

    fn fill_quad(rgba: &mut [u8], w: u32, h: u32, norm_q: Quad, rgb: [u8; 3]) {
        let fw = (w - 1) as f32;
        let fh = (h - 1) as f32;
        let q_px = [
            (norm_q[0].x * fw, norm_q[0].y * fh),
            (norm_q[1].x * fw, norm_q[1].y * fh),
            (norm_q[2].x * fw, norm_q[2].y * fh),
            (norm_q[3].x * fw, norm_q[3].y * fh),
        ];
        for y in 0..h {
            for x in 0..w {
                if point_in_convex_quad_px(x as f32, y as f32, q_px) {
                    let idx = ((y * w + x) * 4) as usize;
                    rgba[idx] = rgb[0];
                    rgba[idx + 1] = rgb[1];
                    rgba[idx + 2] = rgb[2];
                }
            }
        }
    }

    fn fill_rect(rgba: &mut [u8], w: u32, h: u32, rect: [u32; 4], rgb: [u8; 3]) {
        for y in rect[1].min(h)..rect[3].min(h) {
            for x in rect[0].min(w)..rect[2].min(w) {
                let idx = ((y * w + x) * 4) as usize;
                rgba[idx] = rgb[0];
                rgba[idx + 1] = rgb[1];
                rgba[idx + 2] = rgb[2];
            }
        }
    }

    fn max_corner_error(got: Quad, expected: Quad) -> f32 {
        (0..4)
            .map(|i| (got[i].x - expected[i].x).hypot(got[i].y - expected[i].y))
            .fold(0.0_f32, f32::max)
    }

    fn assert_quad_close(label: &str, rgba: &[u8], w: u32, h: u32, expected: Quad, tol: f32) {
        let (got, conf) = detect_document_corners(rgba, w, h);
        assert_eq!(conf, DetectionConfidence::Detected, "{label}: expected Detected");
        let err = max_corner_error(got, expected);
        assert!(
            err < tol,
            "{label}: max corner error {err:.4} >= {tol:.4}; got={got:?}, expected={expected:?}"
        );
    }

    #[test]
    fn benchmark_all_12_autocrop_scenarios() {
        let w = 320u32;
        let h = 420u32;

        // 1. Clean high-contrast doc on dark desk
        let expected1 = [
            Point::new(0.14, 0.12),
            Point::new(0.86, 0.12),
            Point::new(0.86, 0.88),
            Point::new(0.14, 0.88),
        ];
        let mut img1 = make_canvas(w, h, [32, 28, 25]);
        fill_quad(&mut img1, w, h, expected1, [246, 244, 238]);
        assert_quad_close("1_clean_high_contrast", &img1, w, h, expected1, 0.02);

        // 2. Perspective trapezoid (narrow top, wide bottom)
        let expected2 = [
            Point::new(0.24, 0.16),
            Point::new(0.76, 0.16),
            Point::new(0.89, 0.86),
            Point::new(0.11, 0.86),
        ];
        let mut img2 = make_canvas(w, h, [42, 36, 30]);
        fill_quad(&mut img2, w, h, expected2, [244, 242, 236]);
        assert_quad_close("2_perspective_trapezoid", &img2, w, h, expected2, 0.025);

        // 3. Rotated 22-degree document
        let angle = -22.0_f32 * PI / 180.0;
        let ca = angle.cos();
        let sa = angle.sin();
        let rot = |dx: f32, dy: f32| -> Point {
            Point::new(
                0.5 + (dx * ca - dy * sa) / w as f32,
                0.5 + (dx * sa + dy * ca) / h as f32,
            )
        };
        let expected3 = order_corners(&[
            rot(-100.0, -140.0),
            rot(100.0, -140.0),
            rot(100.0, 140.0),
            rot(-100.0, 140.0),
        ])
        .unwrap();
        let mut img3 = make_canvas(w, h, [38, 34, 31]);
        fill_quad(&mut img3, w, h, expected3, [247, 245, 240]);
        assert_quad_close("3_rotated_22deg", &img3, w, h, expected3, 0.025);

        // 4. Cluttered desk with table edge + pen + bright sticky note outside paper
        let expected4 = [
            Point::new(0.16, 0.16),
            Point::new(0.84, 0.16),
            Point::new(0.84, 0.86),
            Point::new(0.16, 0.86),
        ];
        let mut img4 = make_canvas(w, h, [58, 46, 38]);
        fill_rect(&mut img4, w, h, [0, 0, w, 24], [195, 198, 202]); // bright wall/table edge at top
        fill_rect(&mut img4, w, h, [14, 35, 42, 340], [25, 120, 210]); // blue pen on left
        fill_rect(&mut img4, w, h, [282, 330, 314, 405], [252, 232, 96]); // yellow sticky note at bottom-right
        fill_quad(&mut img4, w, h, expected4, [246, 244, 240]);
        assert_quad_close("4_cluttered_desk", &img4, w, h, expected4, 0.03);

        // 5a. Hard directional vertical shadow across right half of paper
        let expected5a = [
            Point::new(0.16, 0.13),
            Point::new(0.84, 0.13),
            Point::new(0.84, 0.87),
            Point::new(0.16, 0.87),
        ];
        let mut img5a = make_canvas(w, h, [51, 44, 38]);
        fill_quad(&mut img5a, w, h, expected5a, [250, 248, 242]);
        for y in 0..h {
            for x in (w / 2)..w {
                let idx = ((y * w + x) * 4) as usize;
                img5a[idx] = (img5a[idx] as f32 * 0.44) as u8;
                img5a[idx + 1] = (img5a[idx + 1] as f32 * 0.44) as u8;
                img5a[idx + 2] = (img5a[idx + 2] as f32 * 0.46) as u8;
            }
        }
        assert_quad_close("5a_vertical_half_shadow", &img5a, w, h, expected5a, 0.03);

        // 5b. Diagonal shadow crossing paper and desk
        let mut img5b = make_canvas(w, h, [55, 48, 42]);
        fill_quad(&mut img5b, w, h, expected5a, [249, 247, 241]);
        for y in 0..h {
            for x in 0..w {
                if (x as f32 * 0.85 + y as f32 * 0.55) > 265.0 {
                    let idx = ((y * w + x) * 4) as usize;
                    img5b[idx] = (img5b[idx] as f32 * 0.42) as u8;
                    img5b[idx + 1] = (img5b[idx + 1] as f32 * 0.42) as u8;
                    img5b[idx + 2] = (img5b[idx + 2] as f32 * 0.45) as u8;
                }
            }
        }
        assert_quad_close("5b_diagonal_shadow", &img5b, w, h, expected5a, 0.03);

        // 5c. Shallow-angle (-3.44 deg) document with 73% hard shadow coverage
        let shallow = -0.06_f32;
        let cs = shallow.cos();
        let ss = shallow.sin();
        let sh_pt = |dx: f32, dy: f32| -> Point {
            Point::new(
                0.5 + (dx * cs - dy * ss) / w as f32,
                0.5 + (dx * ss + dy * cs) / h as f32,
            )
        };
        let expected5c = order_corners(&[
            sh_pt(-108.0, -154.0),
            sh_pt(108.0, -154.0),
            sh_pt(108.0, 154.0),
            sh_pt(-108.0, 154.0),
        ])
        .unwrap();
        let mut img5c = make_canvas(w, h, [51, 44, 38]);
        fill_quad(&mut img5c, w, h, expected5c, [250, 248, 242]);
        let fw_c = (w - 1) as f32;
        let fh_c = (h - 1) as f32;
        let q5c_px = [
            (expected5c[0].x * fw_c, expected5c[0].y * fh_c),
            (expected5c[1].x * fw_c, expected5c[1].y * fh_c),
            (expected5c[2].x * fw_c, expected5c[2].y * fh_c),
            (expected5c[3].x * fw_c, expected5c[3].y * fh_c),
        ];
        let shadow_5c = [
            sh_pt(-50.0, -154.0),
            sh_pt(108.0, -154.0),
            sh_pt(108.0, 154.0),
            sh_pt(-50.0, 154.0),
        ];
        let s5c_px = [
            (shadow_5c[0].x * fw_c, shadow_5c[0].y * fh_c),
            (shadow_5c[1].x * fw_c, shadow_5c[1].y * fh_c),
            (shadow_5c[2].x * fw_c, shadow_5c[2].y * fh_c),
            (shadow_5c[3].x * fw_c, shadow_5c[3].y * fh_c),
        ];
        for y in 0..h {
            for x in 0..w {
                if point_in_convex_quad_px(x as f32, y as f32, q5c_px)
                    && point_in_convex_quad_px(x as f32, y as f32, s5c_px)
                {
                    let idx = ((y * w + x) * 4) as usize;
                    img5c[idx] = 121;
                    img5c[idx + 1] = 121;
                    img5c[idx + 2] = 121;
                }
            }
        }
        assert_quad_close("5c_shallow_tilt_73pct_shadow", &img5c, w, h, expected5c, 0.03);

        // 6. Dense printed text + bold inner border box + dark header bar
        let expected6 = [
            Point::new(0.12, 0.10),
            Point::new(0.88, 0.10),
            Point::new(0.88, 0.90),
            Point::new(0.12, 0.90),
        ];
        let mut img6 = make_canvas(w, h, [34, 30, 28]);
        fill_quad(&mut img6, w, h, expected6, [246, 245, 242]);
        // Bold inner border box inside paper
        fill_rect(&mut img6, w, h, [56, 70, 264, 345], [22, 22, 24]);
        fill_rect(&mut img6, w, h, [62, 76, 258, 339], [246, 245, 242]);
        // Dark header bar
        fill_rect(&mut img6, w, h, [62, 76, 258, 108], [28, 36, 48]);
        // Dense printed text lines
        for row in (122..330).step_by(12) {
            fill_rect(&mut img6, w, h, [72, row, 248, row + 4], [35, 35, 38]);
        }
        assert_quad_close("6_printed_inner_box", &img6, w, h, expected6, 0.025);

        // 7. Low-contrast warm beige/wood desk with grain noise
        let expected7 = [
            Point::new(0.15, 0.14),
            Point::new(0.85, 0.14),
            Point::new(0.85, 0.86),
            Point::new(0.15, 0.86),
        ];
        let mut img7 = make_canvas(w, h, [222, 202, 175]);
        let mut seed = 1337u32;
        for y in 0..h {
            for x in 0..w {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let grain = ((seed >> 24) as i32 % 9) - 4;
                let streak = (((y / 3 + x / 17) % 5) as i32 - 2) * 2;
                let idx = ((y * w + x) * 4) as usize;
                img7[idx] = (222 + grain + streak).clamp(0, 255) as u8;
                img7[idx + 1] = (202 + grain + streak).clamp(0, 255) as u8;
                img7[idx + 2] = (175 + grain + streak).clamp(0, 255) as u8;
            }
        }
        fill_quad(&mut img7, w, h, expected7, [244, 244, 242]);
        assert_quad_close("7_low_contrast_wood_desk", &img7, w, h, expected7, 0.035);

        // 8. Dark document / ID card with white text on light desk
        let expected8 = [
            Point::new(0.18, 0.25),
            Point::new(0.82, 0.25),
            Point::new(0.82, 0.72),
            Point::new(0.18, 0.72),
        ];
        let mut img8 = make_canvas(w, h, [235, 235, 232]);
        fill_quad(&mut img8, w, h, expected8, [28, 42, 72]);
        for row in (130..275).step_by(18) {
            fill_rect(&mut img8, w, h, [80, row, 220, row + 5], [238, 242, 248]);
        }
        assert_quad_close("8_dark_card_light_desk", &img8, w, h, expected8, 0.03);

        // 9a. Small narrow receipt (area ~ 0.14)
        let expected9a = [
            Point::new(0.38, 0.16),
            Point::new(0.60, 0.16),
            Point::new(0.60, 0.80),
            Point::new(0.38, 0.80),
        ];
        let mut img9a = make_canvas(w, h, [40, 34, 30]);
        fill_quad(&mut img9a, w, h, expected9a, [245, 244, 238]);
        assert_quad_close("9a_small_narrow_receipt", &img9a, w, h, expected9a, 0.03);

        // 9b. Landscape ID card (area ~ 0.16)
        let expected9b = [
            Point::new(0.24, 0.34),
            Point::new(0.76, 0.34),
            Point::new(0.76, 0.65),
            Point::new(0.24, 0.65),
        ];
        let mut img9b = make_canvas(w, h, [44, 38, 34]);
        fill_quad(&mut img9b, w, h, expected9b, [244, 243, 240]);
        assert_quad_close("9b_landscape_id_card", &img9b, w, h, expected9b, 0.03);

        // 10. Near-full-frame document (2% margins, area ~ 0.92)
        let expected10 = [
            Point::new(0.02, 0.02),
            Point::new(0.98, 0.02),
            Point::new(0.98, 0.98),
            Point::new(0.02, 0.98),
        ];
        let mut img10 = make_canvas(w, h, [28, 25, 22]);
        fill_quad(&mut img10, w, h, expected10, [248, 247, 242]);
        assert_quad_close("10_near_full_frame", &img10, w, h, expected10, 0.025);

        // 11. Thumb / finger occlusion covering ~18% of left edge
        let expected11 = [
            Point::new(0.16, 0.14),
            Point::new(0.84, 0.14),
            Point::new(0.84, 0.86),
            Point::new(0.16, 0.86),
        ];
        let mut img11 = make_canvas(w, h, [35, 30, 26]);
        fill_quad(&mut img11, w, h, expected11, [246, 244, 239]);
        // Thumb entering from left edge covering y in 180..235 (~18% of 302px side)
        fill_rect(&mut img11, w, h, [0, 180, 96, 235], [202, 148, 122]);
        assert_quad_close("11_thumb_occlusion", &img11, w, h, expected11, 0.035);

        // 12. Flat blank AND pure pseudo-random noise image -> Fallback
        let blank = make_canvas(w, h, [200, 200, 200]);
        let (fb1, conf1) = detect_document_corners(&blank, w, h);
        assert_eq!(conf1, DetectionConfidence::Fallback);
        assert_eq!(fb1, create_inset_quad(0.0));

        let mut noise = vec![255u8; (w * h * 4) as usize];
        let mut rng = 0x1234_5678u32;
        for px in noise.as_chunks_mut::<4>().0 {
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            px[0] = (rng >> 24) as u8;
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            px[1] = (rng >> 24) as u8;
            rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
            px[2] = (rng >> 24) as u8;
            px[3] = 255;
        }
        let (fb2, conf2) = detect_document_corners(&noise, w, h);
        assert_eq!(conf2, DetectionConfidence::Fallback, "random noise must return Fallback");
        assert_eq!(fb2, create_inset_quad(0.0));
    }

    fn draw_text_lines(
        rgba: &mut [u8],
        w: u32,
        h: u32,
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        lines: usize,
        seed: u32,
    ) {
        let mut s = seed;
        for i in 0..lines {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            let frac = 0.55 + 0.45 * ((s >> 8) as f32 / ((1u32 << 24) as f32));
            let y = y0 + (y1 - y0) * (i as f32 / (lines.saturating_sub(1).max(1) as f32));
            let lx1 = x0 + (x1 - x0) * frac;
            fill_rect(
                rgba,
                w,
                h,
                [
                    x0.max(0.0) as u32,
                    y.max(0.0) as u32,
                    lx1.ceil().max(0.0) as u32,
                    (y + 3.0).ceil().max(0.0) as u32,
                ],
                [30, 34, 38],
            );
        }
    }

    #[test]
    fn detects_fullbleed_and_clipped_documents_without_interior_lock() {
        let w = 198u32;
        let h = 256u32;
        let fw = w as f32;
        let fh = h as f32;
        let full_frame = create_inset_quad(0.0);

        // 1. Full-bleed white invoice text page (AWS Page 2 pattern)
        let mut page2 = make_canvas(w, h, [255, 255, 255]);
        fill_rect(&mut page2, w, h, [0, 0, w, 1], [20, 20, 20]);
        draw_text_lines(&mut page2, w, h, fw * 0.055, fh * 0.043, fw * 0.92, fh * 0.64, 34, 7);
        fill_rect(
            &mut page2,
            w,
            h,
            [(fw * 0.84) as u32, (fh * 0.945) as u32, (fw * 0.93) as u32, (fh * 0.96) as u32],
            [40, 40, 40],
        );
        assert_quad_close("fullbleed_invoice_page2", &page2, w, h, full_frame, 0.015);

        // 2. Full-bleed white invoice with tinted bordered summary table (AWS Page 1 pattern)
        let mut page1 = make_canvas(w, h, [255, 255, 255]);
        fill_rect(
            &mut page1,
            w,
            h,
            [(fw * 0.82) as u32, (fh * 0.04) as u32, (fw * 0.92) as u32, (fh * 0.10) as u32],
            [110, 60, 175],
        );
        draw_text_lines(&mut page1, w, h, fw * 0.06, fh * 0.06, fw * 0.55, fh * 0.24, 8, 11);
        let tx0 = (fw * 0.06) as u32;
        let ty0 = (fh * 0.28) as u32;
        let tx1 = (fw * 0.94) as u32;
        let ty1 = (fh * 0.62) as u32;
        fill_rect(&mut page1, w, h, [tx0, ty0, tx1, ty1], [240, 242, 246]);
        fill_rect(&mut page1, w, h, [tx0, ty0, tx1, ty0 + 2], [110, 115, 125]);
        fill_rect(&mut page1, w, h, [tx0, ty1 - 2, tx1, ty1], [110, 115, 125]);
        fill_rect(&mut page1, w, h, [tx0, ty0, tx0 + 2, ty1], [110, 115, 125]);
        fill_rect(&mut page1, w, h, [tx1 - 2, ty0, tx1, ty1], [110, 115, 125]);
        draw_text_lines(&mut page1, w, h, fw * 0.09, fh * 0.32, fw * 0.90, fh * 0.58, 9, 13);
        draw_text_lines(&mut page1, w, h, fw * 0.06, fh * 0.68, fw * 0.70, fh * 0.88, 5, 17);
        assert_quad_close("fullbleed_invoice_with_table", &page1, w, h, full_frame, 0.015);

        // 3. Full-bleed white page with thin 2px decorative frame
        let mut framed = make_canvas(w, h, [255, 255, 255]);
        let fx0 = (fw * 0.08) as u32;
        let fy0 = (fh * 0.08) as u32;
        let fx1 = (fw * 0.92) as u32;
        let fy1 = (fh * 0.92) as u32;
        fill_rect(&mut framed, w, h, [fx0, fy0, fx1, fy0 + 2], [60, 60, 60]);
        fill_rect(&mut framed, w, h, [fx0, fy1 - 2, fx1, fy1], [60, 60, 60]);
        fill_rect(&mut framed, w, h, [fx0, fy0, fx0 + 2, fy1], [60, 60, 60]);
        fill_rect(&mut framed, w, h, [fx1 - 2, fy0, fx1, fy1], [60, 60, 60]);
        draw_text_lines(&mut framed, w, h, fw * 0.14, fh * 0.16, fw * 0.86, fh * 0.84, 16, 47);
        assert_quad_close("fullbleed_printed_frame", &framed, w, h, full_frame, 0.015);

        // 4. Full-bleed off-white vignetted paper + text
        let mut vignetted = make_canvas(w, h, [244, 242, 237]);
        for y in 0..h {
            for x in 0..w {
                let dx = x as f32 / fw - 0.5;
                let dy = y as f32 / fh - 0.5;
                let v = (244.0 - 22.0 * (dx * dx + dy * dy)).round() as u8;
                let idx = ((y * w + x) * 4) as usize;
                vignetted[idx] = v;
                vignetted[idx + 1] = v.saturating_sub(2);
                vignetted[idx + 2] = v.saturating_sub(7);
            }
        }
        draw_text_lines(&mut vignetted, w, h, fw * 0.07, fh * 0.07, fw * 0.93, fh * 0.90, 28, 41);
        assert_quad_close("fullbleed_vignetted_paper", &vignetted, w, h, full_frame, 0.015);

        // 5. Partial-frame: bottom edge clipped by frame y=1.0
        let clipped_bot_expected = [
            Point::new(0.10, 0.10),
            Point::new(0.90, 0.10),
            Point::new(0.90, 1.00),
            Point::new(0.10, 1.00),
        ];
        let mut clipped_bot = make_canvas(w, h, [60, 52, 44]);
        fill_quad(&mut clipped_bot, w, h, clipped_bot_expected, [248, 246, 240]);
        draw_text_lines(&mut clipped_bot, w, h, fw * 0.16, fh * 0.16, fw * 0.84, fh * 0.92, 20, 31);
        assert_quad_close("partial_1_edge_clipped", &clipped_bot, w, h, clipped_bot_expected, 0.03);

        // 6. Partial-frame: left & bottom edges clipped by frame
        let clipped_2_expected = [
            Point::new(0.00, 0.12),
            Point::new(0.88, 0.12),
            Point::new(0.88, 1.00),
            Point::new(0.00, 1.00),
        ];
        let mut clipped_2 = make_canvas(w, h, [52, 46, 42]);
        fill_quad(&mut clipped_2, w, h, clipped_2_expected, [250, 248, 242]);
        draw_text_lines(&mut clipped_2, w, h, fw * 0.08, fh * 0.18, fw * 0.82, fh * 0.92, 18, 37);
        assert_quad_close("partial_2_edges_clipped", &clipped_2, w, h, clipped_2_expected, 0.03);
    }

    fn apply_phone_shadow_and_decor(
        rgba: &mut [u8],
        w: u32,
        h: u32,
        poly: Quad,
        paper_rgb: [u8; 3],
        shadow_rgb: [u8; 3],
    ) {
        let fw = (w - 1) as f32;
        let fh = (h - 1) as f32;
        let poly_px = [
            (poly[0].x * fw, poly[0].y * fh),
            (poly[1].x * fw, poly[1].y * fh),
            (poly[2].x * fw, poly[2].y * fh),
            (poly[3].x * fw, poly[3].y * fh),
        ];
        for y in 0..h {
            let yn = y as f32 / fh;
            for x in 0..w {
                let xn = x as f32 / fw;
                if !point_in_convex_quad_px(x as f32, y as f32, poly_px) {
                    continue;
                }
                let in_shadow = (xn >= 0.36 && yn >= 0.34 && 0.72 * xn + 0.56 * yn >= 0.58)
                    || (yn >= 0.78 && 0.50 * xn + yn >= 0.88);
                let col = if in_shadow { shadow_rgb } else { paper_rgb };
                let idx = ((y * w + x) * 4) as usize;
                rgba[idx] = col[0];
                rgba[idx + 1] = col[1];
                rgba[idx + 2] = col[2];
            }
        }
        // Red ID photo rectangle inside upper-right of letter
        fill_rect(
            rgba,
            w,
            h,
            [(fw * 0.71) as u32, (fh * 0.33) as u32, (fw * 0.90) as u32, (fh * 0.47) as u32],
            [138, 34, 40],
        );
        draw_text_lines(rgba, w, h, fw * 0.14, fh * 0.27, fw * 0.65, fh * 0.44, 6, 51);
        draw_text_lines(rgba, w, h, fw * 0.11, fh * 0.50, fw * 0.92, fh * 0.74, 8, 59);
    }

    #[test]
    fn detects_shadowed_three_side_clipped_paper_ignoring_top_bezel() {
        let w = 192u32;
        let h = 256u32;
        let fh = h as f32;
        let clipped_poly = [
            Point::new(0.06, 0.19),
            Point::new(0.935, 0.20),
            Point::new(1.171, 1.00),
            Point::new(-0.171, 1.00),
        ];
        let clipped_expected = [
            Point::new(0.06, 0.19),
            Point::new(0.935, 0.20),
            Point::new(1.00, 1.00),
            Point::new(0.00, 1.00),
        ];

        // 1. Dark desk + bright laptop bezel strip at top + 3-side-clipped diagonal-shadow paper
        let mut s1 = make_canvas(w, h, [15, 17, 19]);
        fill_rect(&mut s1, w, h, [0, 0, w, (fh * 0.088) as u32], [190, 200, 226]);
        fill_rect(&mut s1, w, h, [0, (fh * 0.082) as u32, w, (fh * 0.095) as u32], [140, 150, 175]);
        apply_phone_shadow_and_decor(&mut s1, w, h, clipped_poly, [206, 214, 216], [98, 114, 118]);
        assert_quad_close("phone_3side_clipped_shadow_bezel", &s1, w, h, clipped_expected, 0.06);
        let (got1, _) = detect_document_corners(&s1, w, h);
        assert!(quad_area(&got1) >= 0.65);

        // 2. Warm wooden desk + 3-side-clipped diagonal-shadow paper
        let mut s2 = make_canvas(w, h, [138, 102, 70]);
        apply_phone_shadow_and_decor(&mut s2, w, h, clipped_poly, [212, 218, 216], [108, 118, 120]);
        assert_quad_close("phone_3side_clipped_wood_desk", &s2, w, h, clipped_expected, 0.06);
        let (got2, _) = detect_document_corners(&s2, w, h);
        assert!(quad_area(&got2) >= 0.65);

        // 3. Tilted all-4-sides-visible paper on dark desk with top bright bezel strip & diagonal shadow
        let all4_expected = [
            Point::new(0.12, 0.22),
            Point::new(0.86, 0.20),
            Point::new(0.94, 0.90),
            Point::new(0.06, 0.92),
        ];
        let mut s3 = make_canvas(w, h, [15, 17, 19]);
        fill_rect(&mut s3, w, h, [0, 0, w, (fh * 0.08) as u32], [185, 195, 225]);
        apply_phone_shadow_and_decor(&mut s3, w, h, all4_expected, [208, 214, 216], [106, 118, 122]);
        assert_quad_close("phone_perspective_all4_shadow_bezel", &s3, w, h, all4_expected, 0.05);
    }

    fn project_test_quad(
        doc_w: f64,
        doc_h: f64,
        pitch_deg: f64,
        yaw_deg: f64,
        roll_deg: f64,
        f_ratio: f64,
        src_w: u32,
        src_h: u32,
        z_dist: f64,
    ) -> Quad {
        let hw = doc_w * 0.5;
        let hh = doc_h * 0.5;
        let pts3d = [
            [-hw, -hh, 0.0],
            [hw, -hh, 0.0],
            [hw, hh, 0.0],
            [-hw, hh, 0.0],
        ];
        let (sp, cp) = pitch_deg.to_radians().sin_cos();
        let (sy, cy) = yaw_deg.to_radians().sin_cos();
        let (sr, cr) = roll_deg.to_radians().sin_cos();
        let f = f_ratio * src_w.max(src_h) as f64;
        let cx = src_w as f64 * 0.5;
        let cy_img = src_h as f64 * 0.5;

        let mut out = [Point::new(0.0, 0.0); 4];
        for (i, [x, y, z]) in pts3d.iter().enumerate() {
            // Rx -> Ry -> Rz
            let y1 = y * cp - z * sp;
            let z1 = y * sp + z * cp;
            let x2 = x * cy + z1 * sy;
            let z2 = -x * sy + z1 * cy;
            let x3 = x2 * cr - y1 * sr;
            let y3 = x2 * sr + y1 * cr;
            let zp = z2 + z_dist;
            let u = f * x3 / zp + cx;
            let v = f * y3 / zp + cy_img;
            out[i] = Point::new((u / src_w as f64) as f32, (v / src_h as f64) as f32);
        }
        out
    }

    #[test]
    fn orders_steep_oblique_corners_without_swapping_tl_and_bl() {
        let oblique = [
            Point::new(0.92, 0.85),
            Point::new(0.04, 0.62),
            Point::new(0.38, 0.30),
            Point::new(0.78, 0.22),
        ];
        let ordered = order_corners(&oblique).expect("4 corners");
        assert_eq!(ordered[0], Point::new(0.38, 0.30));
        assert_eq!(ordered[1], Point::new(0.78, 0.22));
        assert_eq!(ordered[2], Point::new(0.92, 0.85));
        assert_eq!(ordered[3], Point::new(0.04, 0.62));
    }

    #[test]
    fn recovers_3d_aspect_ratio_across_low_top_side_and_oblique_angles() {
        let flat_quad = [
            Point::new(0.1, 0.1),
            Point::new(0.9, 0.1),
            Point::new(0.9, 0.9),
            Point::new(0.1, 0.9),
        ];
        assert_eq!(compute_output_dimensions(4000, 3000, flat_quad, 1600), (1600, 1200));

        let cases = [
            ("low_50deg", 0.7071, 1.0, 50.0, 0.0, 0.0, 0.85),
            ("top_45deg", 0.7071, 1.0, -45.0, 0.0, 0.0, 0.85),
            ("side_45deg", 0.7071, 1.0, 0.0, 45.0, 0.0, 0.85),
            ("oblique_24mm", 0.7071, 1.0, 40.0, 25.0, 10.0, 0.72),
            ("oblique_35mm", 0.7071, 1.0, 40.0, 25.0, 10.0, 1.05),
            ("id_low_45deg", 1.585, 1.0, 45.0, 0.0, 0.0, 0.85),
            ("id_oblique", 1.585, 1.0, 35.0, -30.0, 8.0, 0.85),
        ];
        for (label, dw, dh, p, y, r, fr) in cases {
            let quad = project_test_quad(dw, dh, p, y, r, fr, 1200, 1600, 2.4);
            let (out_w, out_h) = compute_output_dimensions(1200, 1600, quad, 1800);
            let got_ar = out_w as f64 / out_h as f64;
            let true_ar = dw / dh;
            let rel_err = (got_ar - true_ar).abs() / true_ar;
            assert!(
                rel_err < 0.08,
                "{label}: expected AR ~{true_ar:.3}, got {got_ar:.3} ({out_w}x{out_h}, err={:.1}%)",
                rel_err * 100.0
            );
        }
    }

    #[test]
    fn detects_steep_low_top_side_and_oblique_documents() {
        let w = 320u32;
        let h = 420u32;
        let scenarios = [
            ("steep_low_48deg", 48.0, 0.0, 0.0),
            ("steep_top_45deg", -45.0, 0.0, 0.0),
            ("steep_side_44deg", 0.0, 44.0, 0.0),
            ("steep_oblique", 36.0, 22.0, 8.0),
        ];
        for (label, p, y, r) in scenarios {
            let expected = order_corners(&project_test_quad(0.7071, 1.0, p, y, r, 0.85, w, h, 2.3)).unwrap();
            let mut img = make_canvas(w, h, [32, 28, 24]);
            fill_quad(&mut img, w, h, expected, [244, 242, 238]);
            assert_quad_close(label, &img, w, h, expected, 0.045);
        }
    }

    #[test]
    fn bicubic_warp_preserves_crisp_step_edge_and_flat_regions() {
        let w = 64u32;
        let h = 64u32;
        let mut rgba = make_canvas(w, h, [245, 245, 245]);
        fill_rect(&mut rgba, w, h, [28, 12, 34, 52], [20, 22, 24]);
        let full = create_inset_quad(0.0);
        let warped = warp_perspective(&rgba, w, h, full, 96, 96).expect("bicubic warp ok");
        assert_eq!(warped[((10 * 96 + 10) * 4) as usize], 245);
        let mid_black = warped[((48 * 96 + 46) * 4) as usize];
        assert!(mid_black <= 24, "expected crisp dark ink bar center, got {mid_black}");
        assert_eq!(warped[((10 * 96 + 10) * 4 + 3) as usize], 255);
    }

    #[test]
    fn aspect_ratio_guards_frame_clipped_and_noisy_flat_quads() {
        // 3-side clipped quad must never run 3D Zhang-He inversion on artificial frame borders.
        let clipped = [
            Point::new(0.06, 0.22),
            Point::new(0.94, 0.23),
            Point::new(1.0, 1.0),
            Point::new(0.0, 1.0),
        ];
        let (cw, ch) = compute_output_dimensions(1080, 1440, clipped, 1600);
        let top_w = dist2((0.94 - 0.06) * 1080.0, 0.01 * 1440.0);
        let bot_w = 1080.0_f32;
        let left_h = dist2(0.06 * 1080.0, 0.78 * 1440.0);
        let right_h = dist2(0.06 * 1080.0, 0.77 * 1440.0);
        let naive_ar = (top_w.max(bot_w) / left_h.max(right_h)) as f64;
        let got_clipped_ar = cw as f64 / ch as f64;
        assert!(
            (got_clipped_ar - naive_ar).abs() / naive_ar < 0.015,
            "clipped quad AR drifted: got {got_clipped_ar:.4}, naive {naive_ar:.4}"
        );

        // Mild corner jitter on a flat A4 document must stay faithful to naive proportions.
        let noisy_flat = [
            Point::new(0.148, 0.122),
            Point::new(0.844, 0.116),
            Point::new(0.854, 0.878),
            Point::new(0.142, 0.884),
        ];
        let (nw, nh) = compute_output_dimensions(1200, 1600, noisy_flat, 1800);
        let got_flat_ar = nw as f64 / nh as f64;
        let expected_flat_ar = (0.704 * 1200.0) / (0.762 * 1600.0);
        assert!(
            (got_flat_ar - expected_flat_ar).abs() / expected_flat_ar < 0.03,
            "noisy flat quad AR drifted: got {got_flat_ar:.4}, expected ~{expected_flat_ar:.4}"
        );
    }

    #[test]
    fn warped_detected_low_angle_multi_background_document_has_zero_desk_bleed() {
        let w = 360u32;
        let h = 480u32;
        let expected = order_corners(&project_test_quad(0.7071, 1.0, 42.0, 0.0, 2.0, 0.85, w, h, 2.35)).unwrap();
        let mut img = make_canvas(w, h, [42, 30, 22]);
        // Bright silver laptop bezel strip across top of dark wood desk.
        fill_rect(&mut img, w, h, [0, 0, w, h / 10], [202, 208, 218]);
        fill_quad(&mut img, w, h, expected, [238, 236, 230]);
        // Diagonal cool shadow over lower-right half of the paper.
        let fw = (w - 1) as f32;
        let fh = (h - 1) as f32;
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                if img[idx] > 210 && (x as f32 / fw) * 0.72 + (y as f32 / fh) * 0.58 > 0.78 {
                    img[idx] = 114;
                    img[idx + 1] = 148;
                    img[idx + 2] = 152;
                }
            }
        }

        let (corners, conf) = detect_document_corners(&img, w, h);
        assert_eq!(conf, DetectionConfidence::Detected);
        for i in 0..4 {
            let err = dist2(corners[i].x - expected[i].x, corners[i].y - expected[i].y);
            assert!(err < 0.045, "corner {i} err {err:.4} too high");
        }

        let (out_w, out_h) = compute_output_dimensions(w, h, corners, 800);
        let ar = out_w as f64 / out_h as f64;
        assert!((ar - 0.7071).abs() / 0.7071 < 0.08, "expected A4 AR ~0.707, got {ar:.4}");

        let warped = warp_perspective(&img, w, h, corners, out_w, out_h).expect("warp ok");
        let mut dark_rim = 0usize;
        for x in 0..out_w {
            for y in [0, out_h - 1] {
                let i = ((y * out_w + x) * 4) as usize;
                let lum = 0.299 * warped[i] as f32 + 0.587 * warped[i + 1] as f32 + 0.114 * warped[i + 2] as f32;
                if lum < 95.0 {
                    dark_rim += 1;
                }
            }
        }
        for y in 0..out_h {
            for x in [0, out_w - 1] {
                let i = ((y * out_w + x) * 4) as usize;
                let lum = 0.299 * warped[i] as f32 + 0.587 * warped[i + 1] as f32 + 0.114 * warped[i + 2] as f32;
                if lum < 95.0 {
                    dark_rim += 1;
                }
            }
        }
        assert_eq!(dark_rim, 0, "detected warp leaked {dark_rim} dark desk pixels onto the outer rim");
    }
}
