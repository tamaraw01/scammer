use crate::{DetectionConfidence, Point, Quad};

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

    clamped.sort_by(|a, b| {
        let ang_a = (a.y - cy).atan2(a.x - cx);
        let ang_b = (b.y - cy).atan2(b.x - cx);
        ang_a.total_cmp(&ang_b)
    });

    let mut tl_index = 0usize;
    let mut min_sum = f32::INFINITY;
    for (i, p) in clamped.iter().enumerate() {
        let sum = p.x + p.y;
        if sum < min_sum {
            min_sum = sum;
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

fn is_convex_quad(q: &Quad) -> bool {
    let mut sign = 0_i8;
    for i in 0..4 {
        let a = q[i];
        let b = q[(i + 1) % 4];
        let c = q[(i + 2) % 4];
        let cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
        if cross.abs() < 1e-6 {
            return false;
        }
        let current_sign = if cross > 0.0 { 1 } else { -1 };
        if sign == 0 {
            sign = current_sign;
        } else if sign != current_sign {
            return false;
        }
    }
    true
}

pub fn detect_document_corners(rgba: &[u8], width: u32, height: u32) -> (Quad, DetectionConfidence) {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(4))
        .unwrap_or(usize::MAX);
    if width < 16 || height < 16 || rgba.len() < expected {
        return (create_inset_quad(0.06), DetectionConfidence::Fallback);
    }

    let target_max = 240.0_f32;
    let scale = (target_max / (width.max(height) as f32)).min(1.0);
    let sw = ((width as f32 * scale).round() as usize).max(16);
    let sh = ((height as f32 * scale).round() as usize).max(16);
    let src_w = width as usize;
    let src_h = height as usize;

    let mut gray = vec![0.0_f32; sw * sh];
    for y in 0..sh {
        let sy = (((y as f32 / sh as f32) * src_h as f32).floor() as usize).min(src_h - 1);
        for x in 0..sw {
            let sx = (((x as f32 / sw as f32) * src_w as f32).floor() as usize).min(src_w - 1);
            let idx = (sy * src_w + sx) * 4;
            gray[y * sw + x] =
                0.2126 * rgba[idx] as f32 + 0.7152 * rgba[idx + 1] as f32 + 0.0722 * rgba[idx + 2] as f32;
        }
    }

    let mut blurred = vec![0.0_f32; sw * sh];
    for y in 0..sh {
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(sh - 1);
        for x in 0..sw {
            let x0 = x.saturating_sub(1);
            let x1 = (x + 1).min(sw - 1);
            let mut sum = 0.0_f32;
            let mut cnt = 0_u32;
            for ny in y0..=y1 {
                for nx in x0..=x1 {
                    sum += gray[ny * sw + nx];
                    cnt += 1;
                }
            }
            blurred[y * sw + x] = sum / cnt as f32;
        }
    }
    drop(gray);

    let mut grad = vec![0.0_f32; sw * sh];
    let mut sum_g = 0.0_f64;
    let mut sum_g2 = 0.0_f64;
    let mut interior_count = 0usize;

    for y in 1..(sh - 1) {
        for x in 1..(sw - 1) {
            let tl = blurred[(y - 1) * sw + (x - 1)];
            let tc = blurred[(y - 1) * sw + x];
            let tr = blurred[(y - 1) * sw + (x + 1)];
            let ml = blurred[y * sw + (x - 1)];
            let mr = blurred[y * sw + (x + 1)];
            let bl = blurred[(y + 1) * sw + (x - 1)];
            let bc = blurred[(y + 1) * sw + x];
            let br = blurred[(y + 1) * sw + (x + 1)];
            let gx = -tl + tr - 2.0 * ml + 2.0 * mr - bl + br;
            let gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;
            let mag = gx.hypot(gy);
            grad[y * sw + x] = mag;
            sum_g += mag as f64;
            sum_g2 += (mag as f64) * (mag as f64);
            interior_count += 1;
        }
    }
    drop(blurred);

    if interior_count == 0 {
        return (create_inset_quad(0.06), DetectionConfidence::Fallback);
    }

    let mean = sum_g / interior_count as f64;
    let variance = (sum_g2 / interior_count as f64 - mean * mean).max(0.0);
    let threshold = 32.0_f64.max(mean + 1.45 * variance.sqrt()) as f32;

    let mut edge_points = Vec::with_capacity(512);
    let inv_w = 1.0_f32 / (sw - 1) as f32;
    let inv_h = 1.0_f32 / (sh - 1) as f32;
    let neighbor_thresh = threshold * 0.8;

    for y in 2..(sh - 2) {
        for x in 2..(sw - 2) {
            if grad[y * sw + x] < threshold {
                continue;
            }
            let mut neighbors = 0u8;
            for dy in -1isize..=1 {
                for dx in -1isize..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let ny = (y as isize + dy) as usize;
                    let nx = (x as isize + dx) as usize;
                    if grad[ny * sw + nx] >= neighbor_thresh {
                        neighbors += 1;
                    }
                }
            }
            if neighbors >= 2 {
                edge_points.push(Point::new(x as f32 * inv_w, y as f32 * inv_h));
            }
        }
    }

    if edge_points.len() < 30 {
        return (create_inset_quad(0.06), DetectionConfidence::Fallback);
    }

    // Project onto diagonals x+y and x-y to locate extreme quadrilateral corners.
    let mut tl = edge_points[0];
    let mut br = edge_points[0];
    let mut tr = edge_points[0];
    let mut bl = edge_points[0];
    let mut min_sum = f32::INFINITY;
    let mut max_sum = f32::NEG_INFINITY;
    let mut max_diff = f32::NEG_INFINITY;
    let mut min_diff = f32::INFINITY;

    for p in edge_points {
        let s = p.x + p.y;
        let d = p.x - p.y;
        if s < min_sum {
            min_sum = s;
            tl = p;
        }
        if s > max_sum {
            max_sum = s;
            br = p;
        }
        if d > max_diff {
            max_diff = d;
            tr = p;
        }
        if d < min_diff {
            min_diff = d;
            bl = p;
        }
    }

    let Ok(candidate) = order_corners(&[tl, tr, br, bl]) else {
        return (create_inset_quad(0.06), DetectionConfidence::Fallback);
    };

    let area = quad_area(&candidate);
    let min_edge = [
        (candidate[1].x - candidate[0].x).hypot(candidate[1].y - candidate[0].y),
        (candidate[2].x - candidate[1].x).hypot(candidate[2].y - candidate[1].y),
        (candidate[3].x - candidate[2].x).hypot(candidate[3].y - candidate[2].y),
        (candidate[0].x - candidate[3].x).hypot(candidate[0].y - candidate[3].y),
    ]
    .into_iter()
    .fold(f32::INFINITY, f32::min);

    if !is_convex_quad(&candidate) || area < 0.16 || area > 0.96 || min_edge < 0.16 {
        return (create_inset_quad(0.06), DetectionConfidence::Fallback);
    }

    (candidate, DetectionConfidence::Detected)
}

pub fn compute_output_dimensions(src_w: u32, src_h: u32, quad: Quad, max_dim: u32) -> (u32, u32) {
    let [tl, tr, br, bl] = quad;
    let sw = src_w as f32;
    let sh = src_h as f32;
    let top_w = ((tr.x - tl.x) * sw).hypot((tr.y - tl.y) * sh);
    let bot_w = ((br.x - bl.x) * sw).hypot((br.y - bl.y) * sh);
    let left_h = ((bl.x - tl.x) * sw).hypot((bl.y - tl.y) * sh);
    let right_h = ((br.x - tr.x) * sw).hypot((br.y - tr.y) * sh);

    let mut w = (top_w.max(bot_w).round() as u32).max(64);
    let mut h = (left_h.max(right_h).round() as u32).max(64);

    let peak = w.max(h);
    if peak > max_dim && max_dim > 0 {
        let ratio = max_dim as f32 / peak as f32;
        w = ((w as f32 * ratio).round() as u32).max(64);
        h = ((h as f32 * ratio).round() as u32).max(64);
    }
    (w, h)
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
            for c in col..N {
                a[r][c] -= factor * a[col][c];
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
    let sw_i = src_w as isize;
    let sh_i = src_h as isize;
    let sw_u = src_w as usize;

    for dy in 0..out_h {
        let dy_f = dy as f64;
        let row_x = h[1] * dy_f + h[2];
        let row_y = h[4] * dy_f + h[5];
        let row_d = h[7] * dy_f + 1.0;
        let out_row_base = (dy * out_w) as usize;
        for dx in 0..out_w {
            let dx_f = dx as f64;
            let inv_d = 1.0 / (h[6] * dx_f + row_d);
            let sx = (h[0] * dx_f + row_x) * inv_d;
            let sy = (h[3] * dx_f + row_y) * inv_d;

            let x0 = (sx.floor() as isize).clamp(0, sw_i - 1) as usize;
            let y0 = (sy.floor() as isize).clamp(0, sh_i - 1) as usize;
            let x1 = (x0 + 1).min(sw_u - 1);
            let y1 = (y0 + 1).min((src_h - 1) as usize);
            let fx = (sx - x0 as f64).clamp(0.0, 1.0) as f32;
            let fy = (sy - y0 as f64).clamp(0.0, 1.0) as f32;

            let i00 = (y0 * sw_u + x0) * 4;
            let i10 = (y0 * sw_u + x1) * 4;
            let i01 = (y1 * sw_u + x0) * 4;
            let i11 = (y1 * sw_u + x1) * 4;

            let w00 = (1.0 - fx) * (1.0 - fy);
            let w10 = fx * (1.0 - fy);
            let w01 = (1.0 - fx) * fy;
            let w11 = fx * fy;

            let out_idx = (out_row_base + dx as usize) * 4;
            out[out_idx] = (src_rgba[i00] as f32 * w00
                + src_rgba[i10] as f32 * w10
                + src_rgba[i01] as f32 * w01
                + src_rgba[i11] as f32 * w11
                + 0.5)
                .clamp(0.0, 255.0) as u8;
            out[out_idx + 1] = (src_rgba[i00 + 1] as f32 * w00
                + src_rgba[i10 + 1] as f32 * w10
                + src_rgba[i01 + 1] as f32 * w01
                + src_rgba[i11 + 1] as f32 * w11
                + 0.5)
                .clamp(0.0, 255.0) as u8;
            out[out_idx + 2] = (src_rgba[i00 + 2] as f32 * w00
                + src_rgba[i10 + 2] as f32 * w10
                + src_rgba[i01 + 2] as f32 * w01
                + src_rgba[i11 + 2] as f32 * w11
                + 0.5)
                .clamp(0.0, 255.0) as u8;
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
        for px in rgba.chunks_exact_mut(4) {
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
        assert_eq!(fb_corners, create_inset_quad(0.06));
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
}
