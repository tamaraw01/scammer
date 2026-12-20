use crate::{Adjustments, FilterPreset, Rotation};

#[inline]
fn clamp_byte_f32(v: f32) -> u8 {
    if v.is_nan() || v <= 0.0 {
        0
    } else if v >= 255.0 {
        255
    } else {
        v as u8
    }
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn build_luminance(rgba: &[u8], pixel_count: usize) -> Vec<u8> {
    let mut lum = Vec::with_capacity(pixel_count);
    for px in rgba.chunks_exact(4).take(pixel_count) {
        lum.push(clamp_byte_f32(
            0.2126 * px[0] as f32 + 0.7152 * px[1] as f32 + 0.0722 * px[2] as f32,
        ));
    }
    lum
}

#[derive(Default)]
struct MorphScratch {
    tmp: Vec<u8>,
    dq: Vec<usize>,
}

// Monotonic deque maintains sliding min/max across a 1D strided line in O(len) time regardless of radius.
#[allow(clippy::too_many_arguments)]
fn slide_extrema_1d(
    src: &[u8],
    src_offset: usize,
    len: usize,
    src_step: usize,
    dst: &mut [u8],
    dst_offset: usize,
    dst_step: usize,
    radius: usize,
    is_max: bool,
    dq: &mut Vec<usize>,
) {
    dq.clear();
    let mut head = 0usize;
    let mut push_idx = 0usize;

    for out_idx in 0..len {
        let hi = (out_idx + radius).min(len - 1);
        while push_idx <= hi {
            let v = src[src_offset + push_idx * src_step];
            while dq.len() > head {
                let back_val = src[src_offset + dq[dq.len() - 1] * src_step];
                if if is_max { v >= back_val } else { v <= back_val } {
                    dq.pop();
                } else {
                    break;
                }
            }
            dq.push(push_idx);
            push_idx += 1;
        }
        let lo = out_idx.saturating_sub(radius);
        while head < dq.len() && dq[head] < lo {
            head += 1;
        }
        dst[dst_offset + out_idx * dst_step] = src[src_offset + dq[head] * src_step];
    }
}

fn morph_extrema_2d(
    src: &[u8],
    w: usize,
    h: usize,
    radius: usize,
    is_max: bool,
    scratch: &mut MorphScratch,
) -> Vec<u8> {
    let len = w * h;
    scratch.tmp.resize(len, 0);
    for y in 0..h {
        let row_off = y * w;
        slide_extrema_1d(src, row_off, w, 1, &mut scratch.tmp, row_off, 1, radius, is_max, &mut scratch.dq);
    }
    let mut out = vec![0u8; len];
    for x in 0..w {
        slide_extrema_1d(&scratch.tmp, x, h, w, &mut out, x, w, radius, is_max, &mut scratch.dq);
    }
    out
}

fn morph_close_plane(
    src: &[u8],
    w: usize,
    h: usize,
    radius: usize,
    scratch: &mut MorphScratch,
) -> Vec<u8> {
    let dilated = morph_extrema_2d(src, w, h, radius, true, scratch);
    morph_extrema_2d(&dilated, w, h, radius, false, scratch)
}

struct BgField {
    data: Vec<u8>,
    w: usize,
    h: usize,
    scale: usize,
}

impl BgField {
    fn estimate(
        plane: &[u8],
        w: usize,
        h: usize,
        base_radius: usize,
        scratch: &mut MorphScratch,
    ) -> Self {
        let max_dim = w.max(h);
        let scale = if max_dim < 380 || w < 4 || h < 4 {
            1
        } else if max_dim < 900 {
            2
        } else if max_dim < 1400 {
            3
        } else {
            4
        };

        if scale > 1 {
            let dw = w.div_ceil(scale);
            let dh = h.div_ceil(scale);
            let mut ds = Vec::with_capacity(dw * dh);
            for dy in 0..dh {
                let y_start = dy * scale;
                let y_end = (y_start + scale).min(h);
                for dx in 0..dw {
                    let x_start = dx * scale;
                    let x_end = (x_start + scale).min(w);
                    let mut sum = 0u32;
                    let mut count = 0u32;
                    for y in y_start..y_end {
                        let row_off = y * w;
                        for x in x_start..x_end {
                            sum += plane[row_off + x] as u32;
                            count += 1;
                        }
                    }
                    ds.push((sum / count.max(1)) as u8);
                }
            }
            let r_ds = (base_radius / scale).max(4);
            let data = morph_close_plane(&ds, dw, dh, r_ds, scratch);
            Self { data, w: dw, h: dh, scale }
        } else {
            let r = base_radius.max(4);
            let data = morph_close_plane(plane, w, h, r, scratch);
            Self { data, w, h, scale: 1 }
        }
    }

    #[inline]
    fn sample(&self, x: usize, y: usize) -> f32 {
        if self.scale <= 1 {
            return self.data[y * self.w + x] as f32;
        }
        let inv_scale = 1.0 / self.scale as f32;
        let fx = ((x as f32 + 0.5) * inv_scale - 0.5).clamp(0.0, (self.w - 1) as f32);
        let fy = ((y as f32 + 0.5) * inv_scale - 0.5).clamp(0.0, (self.h - 1) as f32);
        let x0 = fx as usize;
        let y0 = fy as usize;
        let x1 = (x0 + 1).min(self.w - 1);
        let y1 = (y0 + 1).min(self.h - 1);
        let tx = fx - x0 as f32;
        let ty = fy - y0 as f32;

        let c00 = self.data[y0 * self.w + x0] as f32;
        let c10 = self.data[y0 * self.w + x1] as f32;
        let c01 = self.data[y1 * self.w + x0] as f32;
        let c11 = self.data[y1 * self.w + x1] as f32;
        let top = c00 + (c10 - c00) * tx;
        let bot = c01 + (c11 - c01) * tx;
        top + (bot - top) * ty
    }
}

struct SmartHdField {
    data: Vec<f32>,
    w: usize,
    h: usize,
    scale: usize,
}

impl SmartHdField {
    #[inline]
    fn sample(&self, x: usize, y: usize) -> f32 {
        if self.scale <= 1 {
            return self.data[y * self.w + x];
        }
        let inv_scale = 1.0 / self.scale as f32;
        let fx = ((x as f32 + 0.5) * inv_scale - 0.5).clamp(0.0, (self.w - 1) as f32);
        let fy = ((y as f32 + 0.5) * inv_scale - 0.5).clamp(0.0, (self.h - 1) as f32);
        let x0 = fx as usize;
        let y0 = fy as usize;
        let x1 = (x0 + 1).min(self.w - 1);
        let y1 = (y0 + 1).min(self.h - 1);
        let tx = fx - x0 as f32;
        let ty = fy - y0 as f32;

        let c00 = self.data[y0 * self.w + x0];
        let c10 = self.data[y0 * self.w + x1];
        let c01 = self.data[y1 * self.w + x0];
        let c11 = self.data[y1 * self.w + x1];
        let top = c00 + (c10 - c00) * tx;
        let bot = c01 + (c11 - c01) * tx;
        top + (bot - top) * ty
    }
}

fn box_blur_f32_3x3(src: &[f32], w: usize, h: usize, passes: usize) -> Vec<f32> {
    let mut cur = src.to_vec();
    let mut nxt = vec![0.0_f32; w * h];
    let wm1 = w - 1;
    let hm1 = h - 1;
    for _ in 0..passes {
        for y in 0..h {
            let ym = y.saturating_sub(1) * w;
            let y0 = y * w;
            let yp = (y + 1).min(hm1) * w;
            for x in 0..w {
                let xm = x.saturating_sub(1);
                let xp = (x + 1).min(wm1);
                let sum = cur[ym + xm]
                    + cur[ym + x]
                    + cur[ym + xp]
                    + cur[y0 + xm]
                    + cur[y0 + x]
                    + cur[y0 + xp]
                    + cur[yp + xm]
                    + cur[yp + x]
                    + cur[yp + xp];
                nxt[y0 + x] = sum * (1.0 / 9.0);
            }
        }
        std::mem::swap(&mut cur, &mut nxt);
    }
    cur
}

fn edge_preserve_smooth_3x3(src: &[f32], w: usize, h: usize, passes: usize) -> Vec<f32> {
    let mut cur = src.to_vec();
    let mut nxt = vec![0.0_f32; w * h];
    let wm1 = w - 1;
    let hm1 = h - 1;
    for _ in 0..passes {
        for y in 0..h {
            let ym = y.saturating_sub(1) * w;
            let y0 = y * w;
            let yp = (y + 1).min(hm1) * w;
            for x in 0..w {
                let xm = x.saturating_sub(1);
                let xp = (x + 1).min(wm1);
                let center = cur[y0 + x];
                let nbrs = [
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
                let mut sum = 0.0_f32;
                let mut cnt = 0.0_f32;
                for v in nbrs {
                    if (v - center).abs() <= 26.0 {
                        sum += v;
                        cnt += 1.0;
                    }
                }
                nxt[y0 + x] = sum / cnt.max(1.0);
            }
        }
        std::mem::swap(&mut cur, &mut nxt);
    }
    cur
}

// Four-axis nearest unmasked paper average seeds photo/graphic interiors before closing or SOR.
fn fill_masked_from_boundary_u8(src: &[u8], mask: &[u8], w: usize, h: usize) -> Vec<u8> {
    let n = w * h;
    let mut out = src.to_vec();
    let mut sum = vec![0.0_f32; n];
    let mut cnt = vec![0u8; n];

    for y in 0..h {
        let row = y * w;
        let mut last = -1.0_f32;
        for x in 0..w {
            let i = row + x;
            if mask[i] == 0 {
                last = src[i] as f32;
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
        last = -1.0;
        for x in (0..w).rev() {
            let i = row + x;
            if mask[i] == 0 {
                last = src[i] as f32;
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
    }
    for x in 0..w {
        let mut last = -1.0_f32;
        for y in 0..h {
            let i = y * w + x;
            if mask[i] == 0 {
                last = src[i] as f32;
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
        last = -1.0;
        for y in (0..h).rev() {
            let i = y * w + x;
            if mask[i] == 0 {
                last = src[i] as f32;
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
    }
    for i in 0..n {
        if mask[i] != 0 && cnt[i] > 0 {
            out[i] = clamp_byte_f32(sum[i] / cnt[i] as f32 + 0.5);
        }
    }
    out
}

fn fill_masked_from_boundary_f32(bg: &mut [f32], mask: &[u8], w: usize, h: usize) {
    let n = w * h;
    let mut sum = vec![0.0_f32; n];
    let mut cnt = vec![0u8; n];

    for y in 0..h {
        let row = y * w;
        let mut last = -1.0_f32;
        for x in 0..w {
            let i = row + x;
            if mask[i] == 0 {
                last = bg[i];
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
        last = -1.0;
        for x in (0..w).rev() {
            let i = row + x;
            if mask[i] == 0 {
                last = bg[i];
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
    }
    for x in 0..w {
        let mut last = -1.0_f32;
        for y in 0..h {
            let i = y * w + x;
            if mask[i] == 0 {
                last = bg[i];
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
        last = -1.0;
        for y in (0..h).rev() {
            let i = y * w + x;
            if mask[i] == 0 {
                last = bg[i];
            } else if last >= 0.0 {
                sum[i] += last;
                cnt[i] += 1;
            }
        }
    }
    for i in 0..n {
        if mask[i] != 0 && cnt[i] > 0 {
            bg[i] = sum[i] / cnt[i] as f32;
        }
    }
}

fn detect_smart_hd_photo_masks(
    ds_r: &[u8],
    ds_g: &[u8],
    ds_b: &[u8],
    bw: usize,
    bh: usize,
) -> (Vec<u8>, Vec<f32>) {
    let n = bw * bh;
    let mut lum_hist = [0u32; 256];
    for i in 0..n {
        let l = clamp_byte_f32(
            0.299 * ds_r[i] as f32 + 0.587 * ds_g[i] as f32 + 0.114 * ds_b[i] as f32,
        );
        lum_hist[l as usize] += 1;
    }
    let p72_target = (n as u32 * 72) / 100;
    let mut acc = 0u32;
    let mut p_thresh = 180u8;
    for (v, &c) in lum_hist.iter().enumerate() {
        acc += c;
        if acc >= p72_target {
            p_thresh = v as u8;
            break;
        }
    }
    // Median (R - B) on bright paper pixels cancels warm tungsten paper tint in skin detection.
    let mut rb_hist = [0u32; 511];
    let mut rb_count = 0u32;
    for i in 0..n {
        let l = clamp_byte_f32(
            0.299 * ds_r[i] as f32 + 0.587 * ds_g[i] as f32 + 0.114 * ds_b[i] as f32,
        );
        if l >= p_thresh {
            let rb = (ds_r[i] as i32 - ds_b[i] as i32 + 255).clamp(0, 510) as usize;
            rb_hist[rb] += 1;
            rb_count += 1;
        }
    }
    let mut paper_rb = 0.0_f32;
    if rb_count > 0 {
        let mid = rb_count / 2;
        let mut r_acc = 0u32;
        for (bin, &c) in rb_hist.iter().enumerate() {
            r_acc += c;
            if r_acc >= mid {
                paper_rb = bin as f32 - 255.0;
                break;
            }
        }
    }

    let mut seeds = vec![0u8; n];
    let mut skin_seeds = vec![0u8; n];
    let mut ds_lum = vec![0.0_f32; n];
    for i in 0..n {
        let r = ds_r[i] as f32;
        let g = ds_g[i] as f32;
        let b = ds_b[i] as f32;
        ds_lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
        let mx = r.max(g).max(b);
        let mn = r.min(g).min(b);
        let chroma = mx - mn;
        let sat = if mx > 1.0 { chroma / mx } else { 0.0 };
        // Deep cool sky shadows on white paper can reach sat ~0.52 with g ~ b >> r;
        // require stronger chroma/sat for dark cyan so shadows never seed photo masks.
        let is_cool_shadow_cyan =
            g > r && b > r && (g - b).abs() <= 16.0 && mx < 165.0 && paper_rb <= 6.0;
        let is_vivid = if is_cool_shadow_cyan {
            sat >= 0.64 && chroma >= 55.0
        } else {
            sat >= 0.45 && chroma >= 40.0
        };
        let is_skin = r > g
            && g > b
            && sat >= 0.28
            && (r - b) - paper_rb >= 34.0
            && (55.0..=232.0).contains(&mx);
        if is_skin {
            skin_seeds[i] = 1;
        }
        if is_vivid || is_skin {
            seeds[i] = 1;
        }
    }

    let mut clean_seeds = vec![0u8; n];
    for y in 0..bh {
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(bh - 1);
        for x in 0..bw {
            let idx = y * bw + x;
            if seeds[idx] == 0 {
                continue;
            }
            let x0 = x.saturating_sub(1);
            let x1 = (x + 1).min(bw - 1);
            let mut cnt = 0u8;
            for ny in y0..=y1 {
                let row = ny * bw;
                for nx in x0..=x1 {
                    cnt += seeds[row + nx];
                }
            }
            if cnt >= 3 {
                clean_seeds[idx] = 1;
            }
        }
    }

    let mut dil_seeds = vec![0u8; n];
    for y in 0..bh {
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(bh - 1);
        for x in 0..bw {
            let x0 = x.saturating_sub(1);
            let x1 = (x + 1).min(bw - 1);
            let mut hit = 0u8;
            'outer: for ny in y0..=y1 {
                let row = ny * bw;
                for nx in x0..=x1 {
                    if clean_seeds[row + nx] != 0 {
                        hit = 1;
                        break 'outer;
                    }
                }
            }
            dil_seeds[y * bw + x] = hit;
        }
    }

    let mut visited = vec![0u8; n];
    let mut photo_bin = vec![0u8; n];
    let mut queue = Vec::with_capacity(256);
    let max_bbox_area = n / 2;

    for start in 0..n {
        if dil_seeds[start] == 0 || visited[start] != 0 {
            continue;
        }
        queue.clear();
        queue.push(start);
        visited[start] = 1;
        let mut head = 0usize;
        let mut min_x = bw;
        let mut max_x = 0usize;
        let mut min_y = bh;
        let mut max_y = 0usize;
        let mut seed_cnt = 0usize;
        let mut skin_cnt = 0usize;

        while head < queue.len() {
            let cur = queue[head];
            head += 1;
            let cy = cur / bw;
            let cx = cur - cy * bw;
            if clean_seeds[cur] != 0 {
                seed_cnt += 1;
                if skin_seeds[cur] != 0 {
                    skin_cnt += 1;
                }
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);
            }
            if cx > 0 {
                let ni = cur - 1;
                if dil_seeds[ni] != 0 && visited[ni] == 0 {
                    visited[ni] = 1;
                    queue.push(ni);
                }
            }
            if cx + 1 < bw {
                let ni = cur + 1;
                if dil_seeds[ni] != 0 && visited[ni] == 0 {
                    visited[ni] = 1;
                    queue.push(ni);
                }
            }
            if cy > 0 {
                let ni = cur - bw;
                if dil_seeds[ni] != 0 && visited[ni] == 0 {
                    visited[ni] = 1;
                    queue.push(ni);
                }
            }
            if cy + 1 < bh {
                let ni = cur + bw;
                if dil_seeds[ni] != 0 && visited[ni] == 0 {
                    visited[ni] = 1;
                    queue.push(ni);
                }
            }
        }

        if seed_cnt < 16 {
            continue;
        }
        let cbw = max_x - min_x + 1;
        let cbh = max_y - min_y + 1;
        let bbox_area = cbw * cbh;
        let fill_ratio = seed_cnt as f32 / bbox_area.max(1) as f32;
        let aspect = (cbw as f32 / cbh.max(1) as f32).max(cbh as f32 / cbw.max(1) as f32);

        // Complete rectangular photo bounding boxes so faces and white/light-blue shirts stay protected.
        if cbw >= 8
            && cbh >= 8
            && seed_cnt >= 28
            && bbox_area <= max_bbox_area
            && fill_ratio >= 0.22
            && aspect <= 3.5
        {
            let mut ext_max_y = max_y;
            // Extend portrait boxes downward across light-colored shirts bounded by photo edges.
            if skin_cnt >= 6 && cbh < ((cbw as f32) * 1.38) as usize && max_y + 1 < bh {
                let y_limit = (bh - 1).min(min_y + ((cbw as f32) * 1.48).round() as usize);
                let bx0 = if cbw > 2 { min_x + 1 } else { min_x };
                let bx1 = if cbw > 2 { max_x - 1 } else { max_x };
                let mut misses = 0usize;
                for y in (max_y + 1)..=y_limit {
                    let row = y * bw;
                    let mut band_sum = 0.0_f32;
                    let mut band_cnt = 0usize;
                    for x in bx0..=bx1 {
                        band_sum += ds_lum[row + x];
                        band_cnt += 1;
                    }
                    let band_lum = band_sum / band_cnt.max(1) as f32;

                    let mut margin_sum = 0.0_f32;
                    let mut margin_cnt = 0usize;
                    if min_x >= 4 {
                        let lx0 = min_x.saturating_sub(8);
                        let lx1 = min_x.saturating_sub(2);
                        for x in lx0..lx1 {
                            margin_sum += ds_lum[row + x];
                            margin_cnt += 1;
                        }
                    }
                    if max_x + 4 < bw {
                        let rx0 = max_x + 3;
                        let rx1 = (max_x + 9).min(bw);
                        for x in rx0..rx1 {
                            margin_sum += ds_lum[row + x];
                            margin_cnt += 1;
                        }
                    }
                    if margin_cnt == 0 {
                        break;
                    }
                    let margin_lum = margin_sum / margin_cnt as f32;
                    let diff = margin_lum - band_lum;

                    let mut border_edge = 0.0_f32;
                    if min_x >= 3 && min_x + 2 < bw {
                        for ox in min_x.saturating_sub(1)..=(min_x + 1).min(bw - 3) {
                            if ox >= 2 {
                                border_edge = border_edge
                                    .max((ds_lum[row + ox + 2] - ds_lum[row + ox - 2]).abs());
                            }
                        }
                    }
                    if max_x >= 3 && max_x + 2 < bw {
                        for ox in max_x.saturating_sub(1)..=(max_x + 1).min(bw - 3) {
                            if ox >= 2 {
                                border_edge = border_edge
                                    .max((ds_lum[row + ox + 2] - ds_lum[row + ox - 2]).abs());
                            }
                        }
                    }

                    if diff >= 9.5 || (border_edge >= 10.0 && diff >= 4.0) {
                        ext_max_y = y;
                        misses = 0;
                    } else {
                        misses += 1;
                        if misses >= 2 {
                            break;
                        }
                    }
                }
            }
            for y in min_y..=ext_max_y {
                let row = y * bw;
                for x in min_x..=max_x {
                    photo_bin[row + x] = 1;
                }
            }
        } else if seed_cnt >= 36 && cbw >= 6 && cbh >= 6 && bbox_area <= max_bbox_area {
            for &cur in &queue {
                if clean_seeds[cur] != 0 {
                    photo_bin[cur] = 1;
                }
            }
        }
    }

    let mut inpaint_mask = vec![0u8; n];
    let mut masked_count = 0usize;
    for y in 0..bh {
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(bh - 1);
        for x in 0..bw {
            let x0 = x.saturating_sub(1);
            let x1 = (x + 1).min(bw - 1);
            let mut hit = 0u8;
            'dil: for ny in y0..=y1 {
                let row = ny * bw;
                for nx in x0..=x1 {
                    if photo_bin[row + nx] != 0 {
                        hit = 1;
                        break 'dil;
                    }
                }
            }
            inpaint_mask[y * bw + x] = hit;
            masked_count += hit as usize;
        }
    }
    if masked_count * 4 > n * 3 {
        inpaint_mask.fill(0);
    }

    let photo_f32: Vec<f32> = photo_bin.iter().map(|&v| v as f32).collect();
    let photo_mask = box_blur_f32_3x3(&photo_f32, bw, bh, 2);
    (inpaint_mask, photo_mask)
}

fn build_smart_hd_rescue_mask(
    ds_r: &[u8],
    ds_g: &[u8],
    ds_b: &[u8],
    inpaint_mask: &[u8],
    bw: usize,
    bh: usize,
    radius: usize,
) -> Vec<u8> {
    let n = bw * bh;
    let mut lum = vec![0.0_f32; n];
    for i in 0..n {
        lum[i] = 0.299 * ds_r[i] as f32 + 0.587 * ds_g[i] as f32 + 0.114 * ds_b[i] as f32;
    }
    let mut rescue = vec![0u8; n];
    let wm1 = bw - 1;
    let hm1 = bh - 1;
    for y in 0..bh {
        let ym = y.saturating_sub(1) * bw;
        let y0 = y * bw;
        let yp = (y + 1).min(hm1) * bw;
        for x in 0..bw {
            let i = y0 + x;
            if inpaint_mask[i] != 0 {
                continue;
            }
            // Gate shadow rescue across all channels jointly so dark ink under cyan glare
            // (where R < 42 while G,B >= 60) never rescues G/B into ink strokes.
            let min_ch = ds_r[i].min(ds_g[i]).min(ds_b[i]);
            let val = lum[i];
            if min_ch < 42 || val < 54.0 {
                continue;
            }
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(wm1);
            let nbrs = [
                lum[ym + xm],
                lum[ym + x],
                lum[ym + xp],
                lum[y0 + xm],
                val,
                lum[y0 + xp],
                lum[yp + xm],
                lum[yp + x],
                lum[yp + xp],
            ];
            let mut sum = 0.0_f32;
            let mut mn = 255.0_f32;
            let mut mx = 0.0_f32;
            for v in nbrs {
                sum += v;
                mn = mn.min(v);
                mx = mx.max(v);
            }
            let mean3 = sum * (1.0 / 9.0);
            if (mean3 - val) <= 4.0 && (mx - mn) <= 38.0 {
                // The middle of a thick stroke can be flat across the entire 3x3 window.
                let across = lum[y0 + x.saturating_sub(radius)].min(lum[y0 + (x + radius).min(wm1)]);
                let down = lum[y.saturating_sub(radius) * bw + x].min(lum[(y + radius).min(hm1) * bw + x]);
                if across.max(down) - val <= 38.0 {
                    rescue[i] = 1;
                }
            }
        }
    }
    rescue
}

fn build_smart_hd_bg_channel(
    ds: &[u8],
    inpaint_mask: &[u8],
    rescue_mask: &[u8],
    bw: usize,
    bh: usize,
    r_text: usize,
    scratch: &mut MorphScratch,
) -> Vec<f32> {
    let n = bw * bh;
    let has_mask = inpaint_mask.iter().any(|&v| v != 0);
    let closed = if has_mask {
        let prefilled = fill_masked_from_boundary_u8(ds, inpaint_mask, bw, bh);
        morph_close_plane(&prefilled, bw, bh, r_text, scratch)
    } else {
        morph_close_plane(ds, bw, bh, r_text, scratch)
    };

    let mut bg: Vec<f32> = closed.iter().map(|&v| v as f32).collect();

    // Concavity-aware shadow rescue tracks shadow wedges and sloped penumbras without lifting ink valleys.
    for i in 0..n {
        if rescue_mask[i] != 0 {
            let val = ds[i] as f32;
            if bg[i] - val > 14.0 {
                bg[i] = val;
            }
        }
    }

    if has_mask {
        fill_masked_from_boundary_f32(&mut bg, inpaint_mask, bw, bh);
        const OMEGA: f32 = 1.65;
        for _ in 0..40 {
            for y in 0..bh {
                let row = y * bw;
                for x in 0..bw {
                    let i = row + x;
                    if inpaint_mask[i] == 0 {
                        continue;
                    }
                    let mut s = 0.0_f32;
                    let mut c = 0.0_f32;
                    if x > 0 {
                        s += bg[i - 1];
                        c += 1.0;
                    }
                    if x + 1 < bw {
                        s += bg[i + 1];
                        c += 1.0;
                    }
                    if y > 0 {
                        s += bg[i - bw];
                        c += 1.0;
                    }
                    if y + 1 < bh {
                        s += bg[i + bw];
                        c += 1.0;
                    }
                    if c > 0.0 {
                        let avg = s / c;
                        bg[i] = (bg[i] + OMEGA * (avg - bg[i])).clamp(20.0, 255.0);
                    }
                }
            }
        }
    }

    if n >= 9 {
        edge_preserve_smooth_3x3(&bg, bw, bh, 2)
    } else {
        bg
    }
}

fn apply_masked_unsharp_in_place(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    photo_mask: &SmartHdField,
    base_amount: f32,
) {
    let w = width as usize;
    let h = height as usize;
    if base_amount <= 0.0 || w < 3 || h < 3 || rgba.len() < w * h * 4 {
        return;
    }

    let row_bytes = w * 4;
    let mut prev_row = rgba[0..row_bytes].to_vec();
    let mut curr_row = rgba[row_bytes..row_bytes * 2].to_vec();

    for y in 1..(h - 1) {
        let next_row_start = (y + 1) * row_bytes;
        let out_row_start = y * row_bytes;
        for x in 1..(w - 1) {
            let pm = photo_mask.sample(x, y);
            let amt = base_amount * (1.0 - 0.70 * pm);
            let col = x * 4;
            for ch in 0..3 {
                let center = curr_row[col + ch] as f32;
                let u = prev_row[col + ch] as f32;
                let d = rgba[next_row_start + col + ch] as f32;
                let l = curr_row[col - 4 + ch] as f32;
                let r = curr_row[col + 4 + ch] as f32;
                let blur = (center * 4.0 + u + d + l + r) * 0.125;
                rgba[out_row_start + col + ch] = clamp_byte_f32(center + amt * (center - blur));
            }
        }
        std::mem::swap(&mut prev_row, &mut curr_row);
        if y + 1 < h - 1 {
            curr_row.copy_from_slice(&rgba[(y + 1) * row_bytes..(y + 2) * row_bytes]);
        }
    }
}

#[inline]
fn eval_lut_257(lut: &[f32; 257], v: f32, black_pt: f32, white_pt: f32) -> f32 {
    let t = ((v - black_pt) / (white_pt - black_pt).max(1.0)).clamp(0.0, 1.0);
    let idx_f = t * 256.0;
    let i0 = (idx_f as usize).min(255);
    let frac = idx_f - i0 as f32;
    255.0 * (lut[i0] + (lut[i0 + 1] - lut[i0]) * frac)
}

// Camera tone curves can darken ink more than paper. Compare the darkest
// neutral strokes at different paper levels after dividing out illumination.
fn measure_ink_lift(
    rgba: &[u8], w: usize, h: usize, paper_at: impl Fn(usize, usize) -> f32,
) -> [f32; 256] {
    let mut counts = [0u32; 16];
    let mut paper_sum = [0.0_f32; 16];
    let mut hist = [[0u32; 160]; 16];
    let step = w.max(h).div_ceil(384).max(1);
    let mut total = 0;
    for y in (0..h).step_by(step) {
        for x in (0..w).step_by(step) {
            let i = (y * w + x) * 4;
            let (r, g, b) = (rgba[i], rgba[i + 1], rgba[i + 2]);
            if g > 163 || r.max(g).max(b) - r.min(g).min(b) > 24 {
                continue;
            }
            let paper = paper_at(x, y);
            if paper < 96.0 {
                continue;
            }
            let ink = (g as f32 * 250.0 / paper) as usize;
            if ink >= 160 {
                continue;
            }
            let bin = paper as usize >> 4;
            counts[bin] += 1;
            paper_sum[bin] += paper;
            hist[bin][ink] += 1;
            total += 1;
        }
    }
    let mut lift = [0.0; 256];
    let min_count = (total as f32 * 0.06).max(32.0);
    let mut levels = Vec::new();
    for bin in 0..16 {
        if (counts[bin] as f32) < min_count {
            continue;
        }
        let mut rank = counts[bin].div_ceil(5);
        let ink = hist[bin].iter().position(|&count| {
            rank = rank.saturating_sub(count);
            rank == 0
        }).unwrap_or(159);
        levels.push((paper_sum[bin] / counts[bin] as f32, ink as f32));
    }
    if levels.len() < 2 {
        return lift;
    }
    let dark = levels[0];
    let light = levels[levels.len() - 1];
    let spread = light.0 - dark.0;
    let delta = light.1 - dark.1;
    if spread < 18.0 || delta < 3.0 || delta > spread {
        return lift;
    }
    for (i, value) in lift.iter_mut().enumerate() {
        *value = delta.min(24.0) * ((light.0 - i as f32) / spread).clamp(0.0, 1.0);
    }
    lift
}

#[inline]
fn ink_correction(lift: &[f32; 256], paper: f32, ink: f32) -> f32 {
    lift[paper as usize] * smoothstep(0.0, 32.0, ink) * (1.0 - smoothstep(145.0, 220.0, ink))
}

fn apply_smart_hd_in_place(rgba: &mut [u8], width: u32, height: u32) {
    let w = width as usize;
    let h = height as usize;
    let max_dim = w.max(h);
    let scale = if max_dim <= 256 || w < 8 || h < 8 {
        1
    } else {
        max_dim.div_ceil(256)
    };
    let bw = w.div_ceil(scale);
    let bh = h.div_ceil(scale);
    let ds_len = bw * bh;

    let mut ds_r = Vec::with_capacity(ds_len);
    let mut ds_g = Vec::with_capacity(ds_len);
    let mut ds_b = Vec::with_capacity(ds_len);
    for by in 0..bh {
        let y0 = by * scale;
        let y1 = (y0 + scale).min(h);
        for bx in 0..bw {
            let x0 = bx * scale;
            let x1 = (x0 + scale).min(w);
            let mut sr = 0u32;
            let mut sg = 0u32;
            let mut sb = 0u32;
            let mut cnt = 0u32;
            for y in y0..y1 {
                let row = y * w;
                for x in x0..x1 {
                    let idx = (row + x) * 4;
                    sr += rgba[idx] as u32;
                    sg += rgba[idx + 1] as u32;
                    sb += rgba[idx + 2] as u32;
                    cnt += 1;
                }
            }
            let denom = cnt.max(1);
            ds_r.push((sr / denom) as u8);
            ds_g.push((sg / denom) as u8);
            ds_b.push((sb / denom) as u8);
        }
    }

    let (inpaint_mask, photo_mask_data) = detect_smart_hd_photo_masks(&ds_r, &ds_g, &ds_b, bw, bh);
    let r_text = (bw.min(bh) / 36).clamp(3, 6);
    let rescue_mask = build_smart_hd_rescue_mask(&ds_r, &ds_g, &ds_b, &inpaint_mask, bw, bh, r_text);
    let mut scratch = MorphScratch::default();
    let bg_r = SmartHdField {
        data: build_smart_hd_bg_channel(&ds_r, &inpaint_mask, &rescue_mask, bw, bh, r_text, &mut scratch),
        w: bw,
        h: bh,
        scale,
    };
    let bg_g = SmartHdField {
        data: build_smart_hd_bg_channel(&ds_g, &inpaint_mask, &rescue_mask, bw, bh, r_text, &mut scratch),
        w: bw,
        h: bh,
        scale,
    };
    let bg_b = SmartHdField {
        data: build_smart_hd_bg_channel(&ds_b, &inpaint_mask, &rescue_mask, bw, bh, r_text, &mut scratch),
        w: bw,
        h: bh,
        scale,
    };
    let photo_mask = SmartHdField {
        data: photo_mask_data,
        w: bw,
        h: bh,
        scale,
    };

    let lift = measure_ink_lift(rgba, w, h, |x, y| {
        if photo_mask.sample(x, y) < 0.1 { bg_g.sample(x, y) } else { 0.0 }
    });
    let mut lut_neutral = [0.0_f32; 257];
    let mut lut_color = [0.0_f32; 257];
    let mut lut_photo = [0.0_f32; 257];
    for i in 0..=256 {
        let v = i as f32 * (1.0 / 256.0);
        lut_neutral[i] = v.powf(1.48);
        lut_color[i] = v.powf(1.14);
        lut_photo[i] = v.powf(1.06);
    }

    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let idx = (row + x) * 4;
            let raw_r = rgba[idx] as f32;
            let raw_g = rgba[idx + 1] as f32;
            let raw_b = rgba[idx + 2] as f32;
            let br = bg_r.sample(x, y).max(28.0);
            let bg = bg_g.sample(x, y).max(28.0);
            let bb = bg_b.sample(x, y).max(28.0);
            let pm = photo_mask.sample(x, y);

            let (mut dr, mut dg, mut db) = (0.0_f32, 0.0_f32, 0.0_f32);
            if pm < 0.995 {
                let nr = (raw_r * (250.0 / br)).clamp(0.0, 255.0);
                let ng = (raw_g * (250.0 / bg)).clamp(0.0, 255.0);
                let nb = (raw_b * (250.0 / bb)).clamp(0.0, 255.0);
                let n_max = nr.max(ng).max(nb);
                let n_min = nr.min(ng).min(nb);
                let n_chroma = n_max - n_min;

                // Gate ink chroma on subtractive (bg - raw) as well as raw/bg so ambient sky glare
                // and JPEG 4:2:0 chroma bleed keep shadowed black ink achromatic.
                let sub_r = (br - raw_r).max(0.0);
                let sub_g = (bg - raw_g).max(0.0);
                let sub_b = (bb - raw_b).max(0.0);
                let sub_chroma = sub_r.max(sub_g).max(sub_b) - sub_r.min(sub_g).min(sub_b);
                let eff_chroma = n_chroma.min(sub_chroma * 1.35);
                let c_mix = smoothstep(24.0, 68.0, eff_chroma);

                let bg_lum = (0.299 * br + 0.587 * bg + 0.114 * bb).max(28.0);
                let raw_lum = 0.299 * raw_r + 0.587 * raw_g + 0.114 * raw_b;
                let lum_n = (raw_lum * (250.0 / bg_lum)).clamp(0.0, 255.0);
                let neutral_n = 0.65 * lum_n + 0.35 * n_min;
                let corrected = neutral_n + ink_correction(&lift, bg, neutral_n);
                let g_neutral = eval_lut_257(&lut_neutral, corrected, 10.0, 240.0);

                if c_mix > 0.01 {
                    let mut cr = eval_lut_257(&lut_color, nr, 4.0, 248.0);
                    let mut cg = eval_lut_257(&lut_color, ng, 4.0, 248.0);
                    let mut cb = eval_lut_257(&lut_color, nb, 4.0, 248.0);
                    let dl = 0.299 * cr + 0.587 * cg + 0.114 * cb;
                    let vib = 1.0 + 0.14 * c_mix;
                    cr = (dl + (cr - dl) * vib).clamp(0.0, 255.0);
                    cg = (dl + (cg - dl) * vib).clamp(0.0, 255.0);
                    cb = (dl + (cb - dl) * vib).clamp(0.0, 255.0);
                    dr = g_neutral + (cr - g_neutral) * c_mix;
                    dg = g_neutral + (cg - g_neutral) * c_mix;
                    db = g_neutral + (cb - g_neutral) * c_mix;
                } else {
                    dr = g_neutral;
                    dg = g_neutral;
                    db = g_neutral;
                }

                let dl2 = 0.299 * dr + 0.587 * dg + 0.114 * db;
                let d_chroma = dr.max(dg).max(db) - dr.min(dg).min(db);
                if dl2 > 226.0 && d_chroma < 28.0 {
                    let w_lift = smoothstep(226.0, 244.0, dl2)
                        * (1.0 - smoothstep(12.0, 28.0, d_chroma));
                    dr += (255.0 - dr) * w_lift;
                    dg += (255.0 - dg) * w_lift;
                    db += (255.0 - db) * w_lift;
                }
            }

            let (fr, fg, fb) = if pm > 0.005 {
                let mut pr = raw_r * (236.0 / br);
                let mut pg = raw_g * (236.0 / bg);
                let mut pb = raw_b * (236.0 / bb);
                let p_max = pr.max(pg).max(pb);
                // Soft highlight roll-off prevents red-channel early clipping on warm skin tones.
                if p_max > 235.0 {
                    let over = p_max - 235.0;
                    let target = 235.0 + 20.0 * (over / (over + 20.0));
                    let s = target / p_max;
                    pr *= s;
                    pg *= s;
                    pb *= s;
                }
                pr = eval_lut_257(&lut_photo, pr, 2.0, 253.0);
                pg = eval_lut_257(&lut_photo, pg, 2.0, 253.0);
                pb = eval_lut_257(&lut_photo, pb, 2.0, 253.0);
                let pl = 0.299 * pr + 0.587 * pg + 0.114 * pb;
                pr = (pl + (pr - pl) * 1.06).clamp(0.0, 255.0);
                pg = (pl + (pg - pl) * 1.06).clamp(0.0, 255.0);
                pb = (pl + (pb - pl) * 1.06).clamp(0.0, 255.0);
                if pm >= 0.995 {
                    (pr, pg, pb)
                } else {
                    (
                        dr * (1.0 - pm) + pr * pm,
                        dg * (1.0 - pm) + pg * pm,
                        db * (1.0 - pm) + pb * pm,
                    )
                }
            } else {
                (dr, dg, db)
            };

            rgba[idx] = clamp_byte_f32(fr);
            rgba[idx + 1] = clamp_byte_f32(fg);
            rgba[idx + 2] = clamp_byte_f32(fb);
            rgba[idx + 3] = 255;
        }
    }

    apply_masked_unsharp_in_place(rgba, width, height, &photo_mask, 0.30);
}

// Rolling 2-row buffer applies the 3x3 unsharp stencil strictly in-place with O(width) scratch RAM.
pub fn apply_unsharp_mask_in_place(rgba: &mut [u8], width: u32, height: u32, amount: f32) {
    let w = width as usize;
    let h = height as usize;
    if amount <= 0.0 || w < 3 || h < 3 || rgba.len() < w * h * 4 {
        return;
    }

    let row_bytes = w * 4;
    let mut prev_row = rgba[0..row_bytes].to_vec();
    let mut curr_row = rgba[row_bytes..row_bytes * 2].to_vec();

    for y in 1..(h - 1) {
        let next_row_start = (y + 1) * row_bytes;
        let out_row_start = y * row_bytes;
        for x in 1..(w - 1) {
            let col = x * 4;
            for ch in 0..3 {
                let center = curr_row[col + ch] as f32;
                let u = prev_row[col + ch] as f32;
                let d = rgba[next_row_start + col + ch] as f32;
                let l = curr_row[col - 4 + ch] as f32;
                let r = curr_row[col + 4 + ch] as f32;
                let blur = (center * 4.0 + u + d + l + r) * 0.125;
                rgba[out_row_start + col + ch] = clamp_byte_f32(center + amount * (center - blur));
            }
        }
        std::mem::swap(&mut prev_row, &mut curr_row);
        if y + 1 < h - 1 {
            curr_row.copy_from_slice(&rgba[(y + 1) * row_bytes..(y + 2) * row_bytes]);
        }
    }
}

fn stretch_channel_bounds(lum: &[u8]) -> (f32, f32) {
    let mut hist = [0u32; 256];
    for &v in lum {
        hist[v as usize] += 1;
    }
    let total = lum.len() as f32;
    let low_cut = total * 0.015;
    let high_cut = total * 0.985;

    let mut acc = 0.0_f32;
    let mut low = 0usize;
    for (v, &count) in hist.iter().enumerate() {
        acc += count as f32;
        if acc >= low_cut {
            low = v;
            break;
        }
    }

    acc = 0.0;
    let mut high = 255usize;
    for (v, &count) in hist.iter().enumerate() {
        acc += count as f32;
        if acc >= high_cut {
            high = v;
            break;
        }
    }

    if high <= low + 12 {
        (0.0, 255.0)
    } else {
        (low as f32, high as f32)
    }
}

/// Applies one preset filter pass to `rgba` without brightness/contrast/sharpness adjustments.
pub fn apply_preset_in_place(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    preset: FilterPreset,
) -> Result<(), &'static str> {
    let w = width as usize;
    let h = height as usize;
    let pixel_count = w.checked_mul(h).ok_or("Pixel count overflow")?;
    let byte_len = pixel_count.checked_mul(4).ok_or("Byte length overflow")?;
    if width == 0 || height == 0 || rgba.len() < byte_len {
        return Err("Invalid RGBA buffer");
    }

    match preset {
        FilterPreset::Original => {}
        FilterPreset::Grayscale => {
            let lum = build_luminance(rgba, pixel_count);
            let (low, high) = stretch_channel_bounds(&lum);
            let scale = 255.0 / (high - low);
            for (i, px) in rgba[..byte_len].chunks_exact_mut(4).enumerate() {
                let v = clamp_byte_f32((lum[i] as f32 - low) * scale);
                px[0] = v;
                px[1] = v;
                px[2] = v;
                px[3] = 255;
            }
        }
        FilterPreset::Bw => {
            let lum = build_luminance(rgba, pixel_count);
            let radius = (w.min(h) / 18).clamp(4, 34);
            let mut scratch = MorphScratch::default();
            let bg = BgField::estimate(&lum, w, h, radius, &mut scratch);
            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let local_bg = bg.sample(x, y);
                    let val = if (lum[i] as f32) < local_bg * 0.79 - 6.0 { 0 } else { 255 };
                    let idx = i * 4;
                    rgba[idx] = val;
                    rgba[idx + 1] = val;
                    rgba[idx + 2] = val;
                    rgba[idx + 3] = 255;
                }
            }
        }
        FilterPreset::SmartHd => {
            apply_smart_hd_in_place(rgba, width, height);
        }
        FilterPreset::Deshadow | FilterPreset::InkSave => {
            let mut r_plane = Vec::with_capacity(pixel_count);
            let mut g_plane = Vec::with_capacity(pixel_count);
            let mut b_plane = Vec::with_capacity(pixel_count);
            for px in rgba[..byte_len].chunks_exact(4) {
                r_plane.push(px[0]);
                g_plane.push(px[1]);
                b_plane.push(px[2]);
            }

            let radius = (w.min(h) / 14).clamp(4, 42);
            let mut scratch = MorphScratch::default();
            let bg_r = BgField::estimate(&r_plane, w, h, radius, &mut scratch);
            let bg_g = BgField::estimate(&g_plane, w, h, radius, &mut scratch);
            let bg_b = BgField::estimate(&b_plane, w, h, radius, &mut scratch);
            drop((r_plane, g_plane, b_plane));
            let lift = if matches!(preset, FilterPreset::Deshadow) {
                measure_ink_lift(rgba, w, h, |x, y| bg_g.sample(x, y))
            } else {
                [0.0; 256]
            };

            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let idx = i * 4;
                    let s_r = bg_r.sample(x, y);
                    let s_g = bg_g.sample(x, y);
                    let s_b = bg_b.sample(x, y);

                    let (r, g, b) = match preset {
                        FilterPreset::InkSave => {
                            let r = rgba[idx] as f32 * (246.0 / s_r.max(52.0));
                            let g = rgba[idx + 1] as f32 * (246.0 / s_g.max(52.0));
                            let b = rgba[idx + 2] as f32 * (246.0 / s_b.max(52.0));
                            let gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                            let v = if gray > 186.0 {
                                255.0
                            } else {
                                ((gray - 120.0) * 1.1 + 128.0).clamp(54.0, 240.0)
                            };
                            (v, v, v)
                        }
                        _ => {
                            let r = rgba[idx] as f32 * (246.0 / s_r.max(52.0));
                            let g = rgba[idx + 1] as f32 * (246.0 / s_g.max(52.0));
                            let b = rgba[idx + 2] as f32 * (246.0 / s_b.max(52.0));
                            let chroma = r.max(g).max(b) - r.min(g).min(b);
                            let shift = ink_correction(&lift, s_g, g) * (1.0 - smoothstep(24.0, 48.0, chroma));
                            (
                                (r + shift - 128.0) * 1.14 + 132.0,
                                (g + shift - 128.0) * 1.14 + 132.0,
                                (b + shift - 128.0) * 1.14 + 132.0,
                            )
                        }
                    };

                    rgba[idx] = clamp_byte_f32(r);
                    rgba[idx + 1] = clamp_byte_f32(g);
                    rgba[idx + 2] = clamp_byte_f32(b);
                    rgba[idx + 3] = 255;
                }
            }
        }
        FilterPreset::Enhance => {
            let lum = build_luminance(rgba, pixel_count);
            let (low, high) = stretch_channel_bounds(&lum);
            let scale = 255.0 / (high - low);
            const SAT_BOOST: f32 = 1.18;
            for px in rgba[..byte_len].chunks_exact_mut(4) {
                let r0 = (px[0] as f32 - low) * scale;
                let g0 = (px[1] as f32 - low) * scale;
                let b0 = (px[2] as f32 - low) * scale;
                let l = 0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0;
                px[0] = clamp_byte_f32(l + (r0 - l) * SAT_BOOST);
                px[1] = clamp_byte_f32(l + (g0 - l) * SAT_BOOST);
                px[2] = clamp_byte_f32(l + (b0 - l) * SAT_BOOST);
                px[3] = 255;
            }
            drop(lum);
            apply_unsharp_mask_in_place(rgba, width, height, 0.3);
        }
        FilterPreset::Brighten => {
            let gamma = 0.72_f32;
            let mut lut = [0u8; 256];
            for (v, slot) in lut.iter_mut().enumerate() {
                *slot = clamp_byte_f32(255.0 * (v as f32 / 255.0).powf(gamma));
            }
            for px in rgba[..byte_len].chunks_exact_mut(4) {
                px[0] = lut[px[0] as usize];
                px[1] = lut[px[1] as usize];
                px[2] = lut[px[2] as usize];
                px[3] = 255;
            }
        }
        FilterPreset::Sharpen => {
            apply_unsharp_mask_in_place(rgba, width, height, 0.85);
        }
    }

    Ok(())
}

/// Applies brightness/contrast via a 256-entry lookup table and optional unsharp sharpening.
pub fn apply_adjustments_in_place(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    adj: Adjustments,
) -> Result<(), &'static str> {
    let w = width as usize;
    let h = height as usize;
    let byte_len = w
        .checked_mul(h)
        .and_then(|p| p.checked_mul(4))
        .ok_or("Byte length overflow")?;
    if width == 0 || height == 0 || rgba.len() < byte_len {
        return Err("Invalid RGBA buffer");
    }

    if adj.brightness != 0.0 || adj.contrast != 0.0 {
        let bright_offset = adj.brightness * 1.4;
        let c = (adj.contrast / 50.0) * 128.0;
        let factor = (259.0 * (c + 255.0)) / (255.0 * (259.0 - c));
        let mut lut = [0u8; 256];
        for (v, slot) in lut.iter_mut().enumerate() {
            *slot = clamp_byte_f32(factor * (v as f32 + bright_offset - 128.0) + 128.0);
        }
        for px in rgba[..byte_len].chunks_exact_mut(4) {
            px[0] = lut[px[0] as usize];
            px[1] = lut[px[1] as usize];
            px[2] = lut[px[2] as usize];
        }
    }

    if adj.sharpness > 0.0 {
        apply_unsharp_mask_in_place(rgba, width, height, (adj.sharpness / 100.0) * 1.1);
    }

    Ok(())
}

pub fn apply_filter_in_place(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    preset: FilterPreset,
    adj: Adjustments,
) -> Result<(), &'static str> {
    apply_preset_in_place(rgba, width, height, preset)?;
    apply_adjustments_in_place(rgba, width, height, adj)
}

pub fn rotate_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    rotation: Rotation,
) -> Result<(Vec<u8>, u32, u32), &'static str> {
    let w = width as usize;
    let h = height as usize;
    let byte_len = w
        .checked_mul(h)
        .and_then(|p| p.checked_mul(4))
        .ok_or("Rotation dimensions overflow")?;
    if rgba.len() < byte_len {
        return Err("RGBA buffer shorter than dimensions");
    }

    if rotation == Rotation::Deg0 {
        return Ok((rgba[..byte_len].to_vec(), width, height));
    }

    let (out_w, out_h) = match rotation {
        Rotation::Deg90 | Rotation::Deg270 => (height, width),
        Rotation::Deg0 | Rotation::Deg180 => (width, height),
    };
    let ow = out_w as usize;
    let mut out = vec![255u8; byte_len];

    for y in 0..h {
        for x in 0..w {
            let (nx, ny) = match rotation {
                Rotation::Deg90 => (h - 1 - y, x),
                Rotation::Deg180 => (w - 1 - x, h - 1 - y),
                Rotation::Deg270 => (y, w - 1 - x),
                Rotation::Deg0 => (x, y),
            };
            let src_idx = (y * w + x) * 4;
            let dst_idx = (ny * ow + nx) * 4;
            out[dst_idx..dst_idx + 4].copy_from_slice(&rgba[src_idx..src_idx + 4]);
        }
    }

    Ok((out, out_w, out_h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_place_unsharp_matches_reference_copy() {
        let w = 9u32;
        let h = 8u32;
        let mut src = vec![0u8; (w * h * 4) as usize];
        for i in 0..src.len() / 4 {
            src[i * 4] = ((i * 37) % 255) as u8;
            src[i * 4 + 1] = ((i * 73) % 255) as u8;
            src[i * 4 + 2] = ((i * 19) % 255) as u8;
            src[i * 4 + 3] = 255;
        }

        let mut expected = src.clone();
        let uw = w as usize;
        let uh = h as usize;
        for y in 1..(uh - 1) {
            for x in 1..(uw - 1) {
                let c = (y * uw + x) * 4;
                let u = ((y - 1) * uw + x) * 4;
                let d = ((y + 1) * uw + x) * 4;
                let l = (y * uw + (x - 1)) * 4;
                let r = (y * uw + (x + 1)) * 4;
                for ch in 0..3 {
                    let blur = (src[c + ch] as f32 * 4.0
                        + src[u + ch] as f32
                        + src[d + ch] as f32
                        + src[l + ch] as f32
                        + src[r + ch] as f32)
                        * 0.125;
                    expected[c + ch] = clamp_byte_f32(src[c + ch] as f32 + 0.55 * (src[c + ch] as f32 - blur));
                }
            }
        }

        apply_unsharp_mask_in_place(&mut src, w, h, 0.55);
        assert_eq!(src, expected);
    }

    #[test]
    fn bw_binary_and_grayscale_neutral_channels() {
        let w = 24u32;
        let h = 24u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                let is_text = (6..18).contains(&x) && y == 12;
                rgba[idx] = if is_text { 22 } else { 235 };
                rgba[idx + 1] = if is_text { 20 } else { 215 };
                rgba[idx + 2] = if is_text { 18 } else { 190 };
                rgba[idx + 3] = 255;
            }
        }

        let mut bw = rgba.clone();
        apply_filter_in_place(&mut bw, w, h, FilterPreset::Bw, Adjustments::default()).unwrap();
        assert!(bw.chunks_exact(4).all(|px| (px[0] == 0 || px[0] == 255) && px[0] == px[1] && px[1] == px[2]));
        assert_eq!(bw[((12 * w + 10) * 4) as usize], 0);
        assert_eq!(bw[0], 255);

        let mut gray = rgba;
        apply_filter_in_place(&mut gray, w, h, FilterPreset::Grayscale, Adjustments::default()).unwrap();
        assert!(gray.chunks_exact(4).all(|px| px[0] == px[1] && px[1] == px[2]));
    }

    #[test]
    fn removes_sharp_hard_shadow_while_preserving_text() {
        let w = 64u32;
        let h = 64u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                let in_shadow = x >= 32;
                let is_text = (y >= 26 && y <= 30) && ((10..24).contains(&x) || (40..54).contains(&x));
                let (r, g, b) = if is_text {
                    if in_shadow { (14, 15, 18) } else { (24, 22, 20) }
                } else if in_shadow {
                    (104, 112, 126)
                } else {
                    (238, 230, 218)
                };
                rgba[idx] = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
                rgba[idx + 3] = 255;
            }
        }

        let mut deshadowed = rgba.clone();
        apply_filter_in_place(&mut deshadowed, w, h, FilterPreset::Deshadow, Adjustments::default()).unwrap();
        let edge_shadow_px = ((10 * w + 33) * 4) as usize;
        let lit_paper_px = ((10 * w + 10) * 4) as usize;
        let shadow_text_px = ((28 * w + 46) * 4) as usize;
        assert!(deshadowed[edge_shadow_px] >= 240);
        assert!(deshadowed[edge_shadow_px + 2] >= 240);
        assert!(deshadowed[lit_paper_px] >= 240);
        assert!(deshadowed[shadow_text_px] < 80);

        let mut hd = rgba;
        apply_filter_in_place(&mut hd, w, h, FilterPreset::SmartHd, Adjustments::default()).unwrap();
        assert_eq!(hd[edge_shadow_px], 255);
        assert!(hd[shadow_text_px] < 70);
    }

    #[test]
    fn smart_hd_preserves_embedded_color_photo_and_smooth_edges() {
        let w = 80u32;
        let h = 80u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                let (r, g, b) = if (44..72).contains(&x) && (12..44).contains(&y) {
                    if (52..64).contains(&x) && (30..44).contains(&y) {
                        (160, 174, 178)
                    } else {
                        (172, 42, 46)
                    }
                } else if y == 60 && (10..70).contains(&x) {
                    let v = (170 + (x - 10)) as u8;
                    (v, v, v)
                } else if y >= 64 && x >= 44 {
                    (75, 125, 126)
                } else if x >= 40 {
                    (104, 114, 126)
                } else {
                    (238, 232, 224)
                };
                rgba[idx] = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
                rgba[idx + 3] = 255;
            }
        }

        apply_filter_in_place(&mut rgba, w, h, FilterPreset::SmartHd, Adjustments::default()).unwrap();

        let lit_paper = ((10 * w + 10) * 4) as usize;
        let cyan_shadow_paper = ((74 * w + 68) * 4) as usize;
        assert!(rgba[lit_paper] >= 252);
        assert_eq!(rgba[cyan_shadow_paper], 255);
        assert_eq!(rgba[cyan_shadow_paper + 1], 255);
        assert_eq!(rgba[cyan_shadow_paper + 2], 255);

        let red_photo = ((20 * w + 48) * 4) as usize;
        assert!(rgba[red_photo] > 165, "red photo should stay vivid, got {}", rgba[red_photo]);
        assert!(
            rgba[red_photo].saturating_sub(rgba[red_photo + 1]) > 85,
            "red photo saturation collapsed: rgb({},{},{})",
            rgba[red_photo],
            rgba[red_photo + 1],
            rgba[red_photo + 2]
        );

        let shirt_px = ((38 * w + 58) * 4) as usize;
        assert!(rgba[shirt_px] > 180, "shirt detail should remain clean, got {}", rgba[shirt_px]);

        let ramp_prev = rgba[((60 * w + 50) * 4) as usize];
        let ramp_next = rgba[((60 * w + 51) * 4) as usize];
        assert!(
            ramp_prev.abs_diff(ramp_next) < 25,
            "expected smooth gray transition without cliff jump, got {ramp_prev} -> {ramp_next}"
        );
    }

    #[test]
    fn smart_hd_preserves_portrait_face_shirt_and_neutralizes_cyan_shadow_ink() {
        let w = 160u32;
        let h = 200u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                let in_deep_corner = x >= 118 && y >= 166;
                let in_shadow = x >= 68;
                let (r, g, b) = if (108..148).contains(&x) && (22..60).contains(&y) {
                    if (120..136).contains(&x) && (32..54).contains(&y) {
                        (96, 76, 67)
                    } else {
                        (122, 52, 48)
                    }
                } else if (108..148).contains(&x) && (60..84).contains(&y) {
                    // Light-blue collared shirt extending below the red backdrop to the bottom of the photo.
                    (94, 144, 145)
                } else if (108..112).contains(&y) && (86..126).contains(&x) {
                    // Black ink with real-camera additive cyan sky glare under shadow.
                    (16, 62, 62)
                } else if (124..128).contains(&y) && (86..126).contains(&x) {
                    // Genuine blue ballpoint ink under the same shadow.
                    (25, 55, 132)
                } else if in_deep_corner {
                    // Deep cyan shadow reaching sat ~0.51; must still clean to white paper.
                    (58, 118, 119)
                } else if in_shadow {
                    (108, 158, 158)
                } else {
                    (206, 222, 212)
                };
                rgba[idx] = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
                rgba[idx + 3] = 255;
            }
        }

        apply_filter_in_place(&mut rgba, w, h, FilterPreset::SmartHd, Adjustments::default()).unwrap();

        // Deep cyan shadow corner must not be mistaken for a color photo.
        let corner = ((182 * w + 138) * 4) as usize;
        assert_eq!((rgba[corner], rgba[corner + 1], rgba[corner + 2]), (255, 255, 255));

        // Black ink in cyan shadow must neutralize to crisp dark gray/black without cyan tint.
        let black_ink = ((110 * w + 106) * 4) as usize;
        assert!(rgba[black_ink] < 65, "expected dark shadow ink, got {:?}", &rgba[black_ink..black_ink + 3]);
        assert!(
            rgba[black_ink].abs_diff(rgba[black_ink + 1]) <= 6
                && rgba[black_ink + 1].abs_diff(rgba[black_ink + 2]) <= 6,
            "black ink kept cyan tint: {:?}",
            &rgba[black_ink..black_ink + 3]
        );

        // Genuine blue pen under shadow must remain clearly blue.
        let blue_ink = ((126 * w + 106) * 4) as usize;
        assert!(
            rgba[blue_ink + 2] > rgba[blue_ink].saturating_add(45),
            "blue pen lost color: {:?}",
            &rgba[blue_ink..blue_ink + 3]
        );

        // Portrait face stays warm natural skin without blowing out to white.
        let face = ((42 * w + 128) * 4) as usize;
        assert!(
            rgba[face] > rgba[face + 1] && rgba[face + 1] > rgba[face + 2] && rgba[face] < 245,
            "face tone degraded: {:?}",
            &rgba[face..face + 3]
        );

        // Light-blue shirt below red backdrop stays protected instead of bleaching to pure white.
        let shirt = ((72 * w + 128) * 4) as usize;
        assert!(
            rgba[shirt] < 240 && rgba[shirt + 2] > rgba[shirt],
            "portrait shirt bleached to white: {:?}",
            &rgba[shirt..shirt + 3]
        );
    }

    #[test]
    fn rotates_dimensions_across_all_quarter_turns() {
        let mut rgba = vec![255u8; 4 * 2 * 4];
        rgba[0] = 10;
        let (r90, w90, h90) = rotate_rgba(&rgba, 4, 2, Rotation::Deg90).unwrap();
        assert_eq!((w90, h90), (2, 4));
        assert_eq!(r90[(0 * 2 + 1) * 4], 10);

        let (_, w180, h180) = rotate_rgba(&rgba, 4, 2, Rotation::Deg180).unwrap();
        assert_eq!((w180, h180), (4, 2));

        let (_, w270, h270) = rotate_rgba(&rgba, 4, 2, Rotation::Deg270).unwrap();
        assert_eq!((w270, h270), (2, 4));
    }
}
