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

// Integral image uses u32 (4 bytes/pixel) when sum <= u32::MAX (<= 16M pixels) to halve RAM vs f64.
enum IntegralImage {
    Small { stride: usize, data: Vec<u32> },
    Large { stride: usize, data: Vec<u64> },
}

impl IntegralImage {
    fn build(values: &[u8], w: usize, h: usize) -> Self {
        let stride = w + 1;
        let len = stride * (h + 1);
        let pixel_count = w * h;
        if pixel_count <= 16_000_000 {
            let mut sat = vec![0u32; len];
            for y in 1..=h {
                let mut row_sum = 0u32;
                let src_row = (y - 1) * w;
                let dst_row = y * stride;
                let prev_row = (y - 1) * stride;
                for x in 1..=w {
                    row_sum += values[src_row + (x - 1)] as u32;
                    sat[dst_row + x] = sat[prev_row + x] + row_sum;
                }
            }
            Self::Small { stride, data: sat }
        } else {
            let mut sat = vec![0u64; len];
            for y in 1..=h {
                let mut row_sum = 0u64;
                let src_row = (y - 1) * w;
                let dst_row = y * stride;
                let prev_row = (y - 1) * stride;
                for x in 1..=w {
                    row_sum += values[src_row + (x - 1)] as u64;
                    sat[dst_row + x] = sat[prev_row + x] + row_sum;
                }
            }
            Self::Large { stride, data: sat }
        }
    }

    #[inline]
    fn query_mean(&self, w: usize, h: usize, cx: usize, cy: usize, radius: usize) -> f32 {
        let x0 = cx.saturating_sub(radius);
        let y0 = cy.saturating_sub(radius);
        let x1 = (cx + radius).min(w - 1);
        let y1 = (cy + radius).min(h - 1);
        let area = ((x1 - x0 + 1) * (y1 - y0 + 1)) as f32;
        match self {
            Self::Small { stride, data } => {
                let a = data[(y1 + 1) * stride + (x1 + 1)] as i64;
                let b = data[y0 * stride + (x1 + 1)] as i64;
                let c = data[(y1 + 1) * stride + x0] as i64;
                let d = data[y0 * stride + x0] as i64;
                ((a + d) - (b + c)) as f32 / area
            }
            Self::Large { stride, data } => {
                let a = data[(y1 + 1) * stride + (x1 + 1)];
                let b = data[y0 * stride + (x1 + 1)];
                let c = data[(y1 + 1) * stride + x0];
                let d = data[y0 * stride + x0];
                ((a + d) - (b + c)) as f32 / area
            }
        }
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

pub fn apply_filter_in_place(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    preset: FilterPreset,
    adj: Adjustments,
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
            let sat = IntegralImage::build(&lum, w, h);
            let radius = (w.min(h) / 28).max(8);
            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let local_mean = sat.query_mean(w, h, x, y, radius);
                    let val = if (lum[i] as f32) < local_mean * 0.87 - 6.0 { 0 } else { 255 };
                    let idx = i * 4;
                    rgba[idx] = val;
                    rgba[idx + 1] = val;
                    rgba[idx + 2] = val;
                    rgba[idx + 3] = 255;
                }
            }
        }
        FilterPreset::Deshadow | FilterPreset::SmartHd | FilterPreset::InkSave => {
            let lum = build_luminance(rgba, pixel_count);
            let sat = IntegralImage::build(&lum, w, h);
            let radius = (w.min(h) / 11).max(12);
            for y in 0..h {
                for x in 0..w {
                    let i = y * w + x;
                    let idx = i * 4;
                    let bg = (sat.query_mean(w, h, x, y, radius) * 1.08).max(42.0);
                    let norm_scale = 244.0 / bg;
                    let mut r = rgba[idx] as f32 * norm_scale;
                    let mut g = rgba[idx + 1] as f32 * norm_scale;
                    let mut b = rgba[idx + 2] as f32 * norm_scale;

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
                            r = (r - 128.0) * 1.12 + 128.0;
                            g = (g - 128.0) * 1.12 + 128.0;
                            b = (b - 128.0) * 1.12 + 128.0;
                        }
                    }

                    rgba[idx] = clamp_byte_f32(r);
                    rgba[idx + 1] = clamp_byte_f32(g);
                    rgba[idx + 2] = clamp_byte_f32(b);
                    rgba[idx + 3] = 255;
                }
            }
            drop(sat);
            drop(lum);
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

    if adj.brightness != 0.0 || adj.contrast != 0.0 {
        let bright_offset = adj.brightness * 1.4;
        let c = (adj.contrast / 50.0) * 128.0;
        let factor = (259.0 * (c + 255.0)) / (255.0 * (259.0 - c));
        for px in rgba[..byte_len].chunks_exact_mut(4) {
            px[0] = clamp_byte_f32(factor * (px[0] as f32 + bright_offset - 128.0) + 128.0);
            px[1] = clamp_byte_f32(factor * (px[1] as f32 + bright_offset - 128.0) + 128.0);
            px[2] = clamp_byte_f32(factor * (px[2] as f32 + bright_offset - 128.0) + 128.0);
        }
    }

    if adj.sharpness > 0.0 {
        apply_unsharp_mask_in_place(rgba, width, height, (adj.sharpness / 100.0) * 1.1);
    }

    Ok(())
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
