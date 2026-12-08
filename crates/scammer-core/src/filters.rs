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
        FilterPreset::Deshadow | FilterPreset::SmartHd | FilterPreset::InkSave => {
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

            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let idx = i * 4;
                    let mut r = rgba[idx] as f32 * (246.0 / bg_r.sample(x, y).max(52.0));
                    let mut g = rgba[idx + 1] as f32 * (246.0 / bg_g.sample(x, y).max(52.0));
                    let mut b = rgba[idx + 2] as f32 * (246.0 / bg_b.sample(x, y).max(52.0));

                    match preset {
                        FilterPreset::SmartHd => {
                            let avg = (r + g + b) / 3.0;
                            if avg > 214.0 {
                                r = 255.0;
                                g = 255.0;
                                b = 255.0;
                            } else {
                                r = (r - 128.0) * 1.24 + 122.0;
                                g = (g - 128.0) * 1.24 + 122.0;
                                b = (b - 128.0) * 1.24 + 122.0;
                            }
                        }
                        FilterPreset::InkSave => {
                            let gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                            let v = if gray > 186.0 {
                                255.0
                            } else {
                                ((gray - 120.0) * 1.1 + 128.0).clamp(54.0, 240.0)
                            };
                            r = v;
                            g = v;
                            b = v;
                        }
                        _ => {
                            r = (r - 128.0) * 1.14 + 132.0;
                            g = (g - 128.0) * 1.14 + 132.0;
                            b = (b - 128.0) * 1.14 + 132.0;
                        }
                    }

                    rgba[idx] = clamp_byte_f32(r);
                    rgba[idx + 1] = clamp_byte_f32(g);
                    rgba[idx + 2] = clamp_byte_f32(b);
                    rgba[idx + 3] = 255;
                }
            }
            if preset == FilterPreset::SmartHd {
                apply_unsharp_mask_in_place(rgba, width, height, 0.55);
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
