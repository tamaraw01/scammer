pub mod filters;
pub mod geometry;
pub mod pdf;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub x: f32,
    pub y: f32,
}

impl Point {
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

pub type Quad = [Point; 4];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DetectionConfidence {
    Detected,
    Fallback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FilterPreset {
    Original = 0,
    SmartHd = 1,
    Enhance = 2,
    Brighten = 3,
    Deshadow = 4,
    Grayscale = 5,
    Bw = 6,
    InkSave = 7,
    Sharpen = 8,
}

impl FilterPreset {
    pub fn from_u8(val: u8) -> Option<Self> {
        match val {
            0 => Some(Self::Original),
            1 => Some(Self::SmartHd),
            2 => Some(Self::Enhance),
            3 => Some(Self::Brighten),
            4 => Some(Self::Deshadow),
            5 => Some(Self::Grayscale),
            6 => Some(Self::Bw),
            7 => Some(Self::InkSave),
            8 => Some(Self::Sharpen),
            _ => None,
        }
    }

    pub fn from_str_id(name: &str) -> Option<Self> {
        match name {
            "original" => Some(Self::Original),
            "smart_hd" => Some(Self::SmartHd),
            "enhance" => Some(Self::Enhance),
            "brighten" => Some(Self::Brighten),
            "deshadow" => Some(Self::Deshadow),
            "grayscale" => Some(Self::Grayscale),
            "bw" => Some(Self::Bw),
            "ink_save" => Some(Self::InkSave),
            "sharpen" => Some(Self::Sharpen),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Adjustments {
    pub brightness: f32,
    pub contrast: f32,
    pub sharpness: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum Rotation {
    Deg0 = 0,
    Deg90 = 90,
    Deg180 = 180,
    Deg270 = 270,
}

impl Rotation {
    pub fn from_u16(deg: u16) -> Option<Self> {
        match deg {
            0 => Some(Self::Deg0),
            90 => Some(Self::Deg90),
            180 => Some(Self::Deg180),
            270 => Some(Self::Deg270),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessPageResult {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Runs perspective warp and rotation in one pass without applying filters.
pub fn warp_and_rotate_rgba(
    src_rgba: &[u8],
    src_w: u32,
    src_h: u32,
    quad: Quad,
    max_dim: u32,
    rotation: u16,
) -> Result<ProcessPageResult, &'static str> {
    let expected = (src_w as usize)
        .checked_mul(src_h as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or("Image dimensions overflow")?;
    if src_w == 0 || src_h == 0 || max_dim == 0 || src_rgba.len() < expected {
        return Err("Invalid source RGBA buffer");
    }

    let rot = Rotation::from_u16(rotation).ok_or("Unsupported rotation angle")?;
    let (out_w, out_h) = geometry::compute_output_dimensions(src_w, src_h, quad, max_dim);
    let warped = geometry::warp_perspective(src_rgba, src_w, src_h, quad, out_w, out_h)?;

    if rot == Rotation::Deg0 {
        return Ok(ProcessPageResult {
            data: warped,
            width: out_w,
            height: out_h,
        });
    }

    let (rotated, rw, rh) = filters::rotate_rgba(&warped, out_w, out_h, rot)?;
    Ok(ProcessPageResult {
        data: rotated,
        width: rw,
        height: rh,
    })
}

/// Runs perspective warp, in-place enhancement filters, and rotation in one pass.
pub fn process_page_rgba(
    src_rgba: &[u8],
    src_w: u32,
    src_h: u32,
    quad: Quad,
    max_dim: u32,
    preset: FilterPreset,
    adj: Adjustments,
    rotation: u16,
) -> Result<ProcessPageResult, &'static str> {
    let mut res = warp_and_rotate_rgba(src_rgba, src_w, src_h, quad, max_dim, rotation)?;
    filters::apply_filter_in_place(&mut res.data, res.width, res.height, preset, adj)?;
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::create_inset_quad;

    #[test]
    fn process_page_fused_rotates_and_filters() {
        let w = 24u32;
        let h = 16u32;
        let mut rgba = vec![240u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                rgba[idx] = 220;
                rgba[idx + 1] = 180;
                rgba[idx + 2] = 100;
                rgba[idx + 3] = 255;
            }
        }
        let res = process_page_rgba(
            &rgba,
            w,
            h,
            create_inset_quad(0.0),
            512,
            FilterPreset::Bw,
            Adjustments::default(),
            90,
        )
        .expect("fused pipeline succeeds");

        assert_eq!(res.width, 64);
        assert_eq!(res.height, 64);
        assert_eq!(res.data.len(), 64 * 64 * 4);
        assert!(res.data.chunks_exact(4).all(|px| (px[0] == 0 || px[0] == 255) && px[0] == px[1] && px[1] == px[2] && px[3] == 255));
    }
}
